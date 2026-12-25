import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { CreateBuddySessionOptions } from '../../createBuddySession'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAssistantMessageEventStream, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExecutionStorageFixture } from '../../../../storage/__tests__/executionFixture'
import { openBuddySqliteDatabase } from '../../../../storage/database'
import { createBuddySession } from '../../createBuddySession'
import { BuddyTreeStore } from '../BuddyTreeStore'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'buddy-sdk-batch-'))
  const databasePath = join(cwd, 'buddy', 'buddy.sqlite3')
  const database = openBuddySqliteDatabase({ databasePath })
  const reader = new DatabaseSync(databasePath, { readOnly: true })
  const { threads, runs } = createExecutionStorageFixture(databasePath, database)
  const { conversationId, threadId, branchId } = runs.findById('root')!
  const conversationsDirectory = join(cwd, 'conversations')
  const store = new BuddyTreeStore({ conversationsDirectory, threads })
  cleanups.push(async () => {
    store.dispose()
    reader.close()
    database.close()
    await rm(cwd, { recursive: true, force: true })
  })

  const { manager, rootId } = await store.open(conversationId, cwd, threadId)
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = { ...modelRuntime.getModels().find(m => m.provider === 'anthropic')!, reasoning: false }
  await modelRuntime.setRuntimeApiKey(model.provider, 'offline-batch-test')
  vi.spyOn(modelRuntime, 'streamSimple').mockImplementation((target) => {
    const stream = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant',
      api: target.api,
      model: target.id,
      provider: target.provider,
      timestamp: 1,
      stopReason: 'stop',
      content: [{ type: 'text', text: 'Done' }],
      usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    queueMicrotask(() => stream.push({ type: 'done', reason: 'stop', message }))
    return stream
  })

  const rows = reader.prepare('SELECT entry_json FROM session_entries WHERE session_file = ? ORDER BY seq')
  const persisted = () => rows.all(manager.getSessionFile()!).map(row => JSON.parse(String(row.entry_json)) as SessionEntry)
  const sql = vi.spyOn(database, 'exec')
  async function create(inProcessExtensions: CreateBuddySessionOptions['inProcessExtensions'] = []) {
    const result = await createBuddySession({
      cwd,
      conversationId,
      threadId,
      branchId,
      conversationsDirectory,
      canonicalRoot: cwd,
      agentDir: join(cwd, 'agent'),
      sessionManager: manager,
      approvalPolicy: 'policy',
      executionProfile: 'read_only',
      modelRuntime,
      model,
      thinkingLevel: 'high',
      inProcessExtensions,
      resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'test' },
    })
    cleanups.push(() => result.shutdown('quit'))
    return result.session
  }
  return { database, sql, model, create, manager, rootId, persisted }
}

describe('native SDK writes to the SQLite session tree', () => {
  it('commits the model and effective thinking level in one transaction', async () => {
    const { sql, model, create, manager, persisted, rootId } = await fixture()
    const session = await create()
    expect(session.thinkingLevel).toBe('off')
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
    const entries = persisted()
    expect(entries).toEqual(manager.getEntries())
    expect(entries).toMatchObject([
      { id: rootId },
      { parentId: rootId, type: 'model_change', provider: model.provider, modelId: model.id },
      { parentId: entries[1]!.id, type: 'thinking_level_change', thinkingLevel: 'off' },
    ])
    expect(manager.getLeafId()).toBe(entries[2]!.id)
  })

  it('commits a generated system patch and the user input together before the first request', async () => {
    const { sql, create, manager, persisted } = await fixture()
    const session = await create()
    const read = () => persisted().flatMap(entry => entry.type === 'message' ? [entry.message.role] : [])
    const beforeProvider: string[][] = []
    const stream = session.agent.streamFunction!
    session.agent.streamFunction = (...args) => {
      beforeProvider.push(read())
      return stream(...args)
    }
    sql.mockClear()
    await session.prompt('First')
    expect(beforeProvider).toEqual([['system', 'user']])
    expect(read()).toEqual(['system', 'user', 'assistant'])
    expect(sql.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(2)
    expect(manager.getEntries()).toEqual(persisted())
  })

  it('rolls back the system patch with rejected input and leaves the session unchanged', async () => {
    const { database, sql, create, manager, persisted } = await fixture()
    const session = await create()
    const original = persisted()
    database.exec(`CREATE TEMP TRIGGER reject_input BEFORE INSERT ON session_entries
      WHEN json_extract(NEW.entry_json, '$.message.role') = 'user'
      BEGIN SELECT RAISE(ABORT, 'input rejected'); END`)
    sql.mockClear()
    await expect(session.prompt('First')).rejects.toThrow()
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']])
    expect(manager.getEntries()).toEqual(original)
    expect(persisted()).toEqual(original)
    expect(session.messages).toEqual([])
  })

  it.each(['extension', 'subscriber'])('keeps the committed system patch visible to a custom %s', async (kind) => {
    const { create, persisted } = await fixture()
    const seen: string[][] = []
    function inspect() {
      seen.push(persisted().flatMap(entry => entry.type === 'message' ? [entry.message.role] : []))
    }
    const session = await create(kind === 'extension'
      ? [{
          name: 'lexora-read-journal',
          factory(pi) {
            pi.on('message_end', ({ message }) => {
              if (message.role === 'user')
                inspect()
            })
          },
        }]
      : [])
    if (kind === 'subscriber') {
      session.subscribe((event) => {
        if (event.type === 'message_start' && event.message.role === 'user')
          inspect()
      })
    }
    await session.prompt('First')
    expect(seen).toEqual([['system']])
  })

  it('leaves no model change behind when the thinking level is rejected', async () => {
    const { database, sql, create, manager, persisted, rootId } = await fixture()
    const original = persisted()
    database.exec(`
      CREATE TEMP TRIGGER reject_thinking BEFORE INSERT ON session_entries
      WHEN json_extract(NEW.entry_json, '$.type') = 'thinking_level_change'
      BEGIN SELECT RAISE(ABORT, 'thinking rejected'); END
    `)
    sql.mockClear()
    await expect(create()).rejects.toMatchObject({ code: 'SESSION_STORAGE_UNAVAILABLE' })
    expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']])
    expect(manager.getLeafId()).toBe(rootId)
    expect(manager.getEntries()).toEqual(original)
    expect(persisted()).toEqual(original)
  })

  it.each([false, true])('commits turn boundary entries before publishing either one (reject second = %s)', async (rejectSecond) => {
    const { database, sql, create, manager, persisted } = await fixture()
    const session = await create([{
      name: 'lexora-batch-test',
      factory(pi) {
        pi.on('turn_end', () => {
          sql.mockClear()
          return { entries: [
            { type: 'custom', customType: 'batch.first', data: { n: 1 } },
            { type: 'custom_message', customType: 'batch.second', content: 'report', display: false },
          ] }
        })
      },
    }])
    if (rejectSecond) {
      database.exec(`
        CREATE TEMP TRIGGER reject_second BEFORE INSERT ON session_entries
        WHEN json_extract(NEW.entry_json, '$.customType') = 'batch.second'
        BEGIN SELECT RAISE(ABORT, 'second rejected'); END
      `)
    }
    const observed: string[][] = []
    const visible = () => persisted().flatMap(entry =>
      (entry.type === 'custom' || entry.type === 'custom_message') && entry.customType.startsWith('batch.') ? [entry.customType] : [])
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'entry_appended')
        observed.push(visible())
    })
    try {
      const turn = session.prompt('Test', { expandPromptTemplates: false, source: 'rpc' })
      if (rejectSecond) {
        await expect(turn).rejects.toThrow()
        expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']])
        expect(visible()).toEqual([])
        expect(observed).toEqual([])
      }
      else {
        await turn
        expect(sql.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']])
        expect(observed).toEqual([['batch.first', 'batch.second'], ['batch.first', 'batch.second']])
        expect(manager.buildSessionContext().messages.at(-1)).toMatchObject({ role: 'custom', customType: 'batch.second', content: 'report' })
      }
      expect(persisted()).toEqual(manager.getEntries())
    }
    finally {
      unsubscribe()
    }
  })
})

it('isolates in-place context extension edits from native messages and stored rows', async () => {
  const { create, manager, persisted } = await fixture()
  const session = await create([{
    name: 'lexora-mutable-context',
    factory(pi) {
      pi.on('context', (event) => {
        const message = event.messages.find(m => m.role === 'user')
        if (message?.role === 'user')
          message.content = 'local change'
      })
    },
  }])
  manager.appendMessage({ role: 'user', content: 'stored', timestamp: 1 })
  const { messages } = manager.buildSessionContext()
  const view = await session.agent.transformContext!(messages)
  expect(view).toContainEqual(expect.objectContaining({ content: 'local change' }))
  expect(manager.buildSessionContext().messages.at(-1)).toMatchObject({ content: 'stored' })
  expect(persisted().at(-1)).toMatchObject({ message: { content: 'stored' } })
})

it('isolates unknown context_with_system writers from the native journal', async () => {
  const { create, manager, persisted } = await fixture()
  const session = await create([{
    name: 'lexora-unreviewed-projection',
    factory(pi) {
      pi.on('context_with_system', (event) => {
        const message = event.messages.find(m => m.role === 'user')
        if (message?.role === 'user' && Array.isArray(message.content)) {
          const part = message.content[0]
          if (part?.type === 'text')
            part.text = 'request only'
        }
      })
    },
  }])
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'original' }], timestamp: 1 })
  const { messages } = manager.buildSessionContext()
  const view = await session.agent.transformContext!(messages)
  expect(view.at(-1)).toMatchObject({ content: [{ text: 'request only' }] })
  expect(messages.at(-1)).toMatchObject({ content: [{ text: 'original' }] })
  expect(persisted().at(-1)).toMatchObject({ message: { content: [{ text: 'original' }] } })
})

it('shares only the exact native projection with built-in context readers', async () => {
  const { create, manager } = await fixture()
  const session = await create()
  manager.appendMessage({ role: 'user', content: 'read only', timestamp: 1 })
  const { messages } = manager.buildSessionContext()
  const view = await session.agent.transformContext!(messages)
  expect(view).not.toBe(messages)
  expect(view.at(-1)).toBe(messages.at(-1))
  expect(Object.isFrozen(view.at(-1))).toBe(true)
  const mutable = structuredClone(messages)
  const isolated = await session.agent.transformContext!(mutable)
  expect(isolated.at(-1)).not.toBe(mutable.at(-1))
  expect(isolated).toEqual(mutable)
})

it('uses the committed projection for live requests and isolates mutable extension views', async () => {
  const { create, manager } = await fixture()
  const session = await create()
  const transform = session.agent.transformContext!
  const observed: boolean[] = []
  session.agent.transformContext = async (messages, signal) => {
    const durable = manager.buildSessionContext().messages
    const view = await transform(messages, signal)
    observed.push(
      messages !== durable && messages.length === durable.length
      && messages.every((message, index) => message === durable[index] && Object.isFrozen(message))
      && view.includes(durable.at(-1)!),
    )
    return view
  }
  await session.prompt('First')
  await session.prompt('Second')
  expect(observed).toEqual([true, true])
})
