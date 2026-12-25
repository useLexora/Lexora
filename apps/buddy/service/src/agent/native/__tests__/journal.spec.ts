import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { releaseSession, runNative } from '../client'
import { preloadJournal } from '../journal'
import { NativeSessionManager } from '../manager'
import { Transcript } from '../transcript'

const roots: string[] = []
const resources: { close: () => void }[] = []
afterEach(async () => {
  for (const resource of resources.splice(0))
    resource.close()
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true })
})

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: 1 }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'buddy-journal-'))
  roots.push(root)
  const manager = SessionManager.create(root, root)
  const first = user('青岚🧭')
  const chosen = user('选择的分支\n保留 "引号"')
  const parent = manager.appendMessage(first)
  const leaf = manager.appendMessage(chosen)
  manager.branch(parent)
  const sibling = user('另一分支')
  manager.appendMessage(sibling)
  manager.branch(leaf)
  function preload(directory = root) {
    const journal = preloadJournal(manager, directory)!
    resources.push(journal)
    return journal
  }
  return { root, manager, path: manager.getSessionFile()!, messages: [first, chosen], sibling, preload }
}

function loop(transcript: Transcript, messages: object[]) {
  return {
    ...transcript.begin(),
    context: { messages: transcript.project(messages, true), tools: [] },
    additions: transcript.additions(),
    model: {},
    options: {},
    sequential: false,
  }
}

describe('native journal snapshots', () => {
  it('isolates nested extension data and preserves special JSON keys on a live resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-live-json-'))
    roots.push(root)
    const manager = NativeSessionManager.create(root, root)
    const message = {
      ...user('original'),
      metadata: {
        ['__proto__']: { list: [{ value: 'initial' }] },
        constructor: [null, 1, true],
      },
    }
    manager.appendMessage(message)
    const journal = preloadJournal(manager, root)!
    resources.push(journal)
    const messages = manager.buildSessionContext().messages as typeof message[]
    const restored = (await journal.claim(messages))!
    resources.push(restored.transcript)
    const live = restored.messages[0]!
    expect(Object.getPrototypeOf(live.metadata)).toBe(Object.prototype)
    expect(Object.hasOwn(live.metadata, '__proto__')).toBe(true)
    expect(live).toEqual(message)
    const nested = Object.getOwnPropertyDescriptor(live.metadata, '__proto__')!.value as { list: { value: string }[] }
    nested.list[0]!.value = 'updated'
    live.metadata.constructor.push(false)
    expect(messages[0]).toEqual(message)
    expect(restored.transcript.read(0)).toEqual(message)
    expect(restored.transcript.project(restored.messages)).toEqual({ keep: 0, append: [1] })
  })

  it('seeds the worker from the selected live projection, including edits without a disk snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-live-'))
    roots.push(root)
    const manager = NativeSessionManager.create(root, root)
    const first = manager.appendMessage(user('original'))
    const leaf = manager.appendContextEdit(first, { content: 'edited' })
    manager.branch(first)
    manager.appendMessage(user('unselected'))
    manager.branch(leaf)
    await rm(manager.getSessionFile()!, { force: true })

    const journal = preloadJournal(manager, root)!
    resources.push(journal)
    const messages = manager.buildSessionContext().messages
    expect(messages).toEqual([{ ...user(''), content: 'edited' }])
    const restored = (await journal.claim(messages))!
    resources.push(restored.transcript)
    expect(restored.transcript.project(restored.messages)).toEqual({ keep: 1, append: [] })
    const edited = restored.messages[0]!
    if (edited.role === 'user')
      edited.content = 'extension'
    expect(restored.transcript.project(restored.messages)).toEqual({ keep: 0, append: [1] })
    expect(manager.buildSessionContext().messages[0]).toMatchObject({ content: 'edited' })
  })

  it('declines a live prefix after branch reselection and keeps the new leaf', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-reselect-'))
    roots.push(root)
    const manager = NativeSessionManager.create(root, root)
    manager.appendMessage(user('branch A'))
    const journal = preloadJournal(manager, root)!
    resources.push(journal)
    manager.resetLeaf()
    const leaf = manager.appendMessage(user('branch B'))
    expect(await journal.claim(manager.buildSessionContext().messages)).toBeUndefined()
    expect(manager.getLeafId()).toBe(leaf)
  })

  it('loads the selected UTF-8 branch once and runs it without resending its messages', async () => {
    const { manager, messages, path, preload } = await fixture()
    const original = await readFile(path)
    const journal = preload()
    const restored = await journal.claim(messages)
    expect(restored).toBeDefined()
    const { messages: live, transcript } = restored!
    resources.push(transcript)
    expect(await journal.claim(messages)).toBeUndefined()
    journal.close()
    expect(live).toEqual(manager.buildSessionContext().messages)
    const input = loop(transcript, live)
    expect(input.previous).toBeTruthy()
    expect(input.context.messages).toEqual({ keep: 2, append: [] })
    expect(input.additions).toBeUndefined()
    const calls: string[] = []
    const result = await runNative<{ retained: boolean }>('loop', input, (method) => {
      calls.push(method)
      if (method === 'poll')
        return []
      if (method === 'stream')
        return { message: { role: 'assistant', content: [], stopReason: 'stop' } }
    })
    expect(result.retained).toBe(true)
    transcript.finish(input.key)
    expect(calls.filter(method => method === 'stream')).toHaveLength(1)
    live[0]!.content[0]!.text = 'edited by an extension'
    expect(manager.buildSessionContext().messages).toEqual([user('青岚🧭'), messages[1]])
    expect(transcript.read(0)).toEqual(user('青岚🧭'))
    expect(await readFile(path)).toEqual(original)
  })

  it('rejects a different session ID even if the selected messages match', async () => {
    const { path, manager, messages, preload } = await fixture()
    const bytes = (await readFile(path, 'utf8')).replace(manager.getSessionId(), 'another-session')
    await writeFile(path, bytes)
    expect(await preload().claim(messages)).toBeUndefined()
    expect(await readFile(path, 'utf8')).toBe(bytes)
  })

  it('rejects a mismatched count and a sibling branch with the same count', async () => {
    const { messages, sibling, preload } = await fixture()
    expect(await preload().claim(messages.slice(0, 1))).toBeUndefined()
    expect(await preload().claim([messages[0]!, sibling])).toBeUndefined()
  })

  it('discards an outstanding snapshot when closed before the read completes', async () => {
    const { messages, preload } = await fixture()
    const journal = preload()
    const pending = journal.claim(messages)
    journal.close()
    journal.close()
    expect(await pending).toBeUndefined()
  })

  it('declines in-memory, empty, out-of-scope and missing journals without creating files', async () => {
    const { root, path, messages, preload } = await fixture()
    expect(preloadJournal(SessionManager.create(root, root), root)).toBeUndefined()
    const memory = SessionManager.inMemory(root)
    memory.appendMessage(messages[0]!)
    expect(preloadJournal(memory, root)).toBeUndefined()
    const other = await mkdtemp(join(tmpdir(), 'buddy-unrelated-'))
    roots.push(other)
    expect(await preload(other).claim(messages)).toBeUndefined()
    await rm(path)
    expect(await preload().claim(messages)).toBeUndefined()
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports a lost lease before callbacks and rebuilds a complete snapshot', async () => {
    const { messages, preload } = await fixture()
    const restored = await preload().claim(messages)
    const { transcript } = restored!
    resources.push(transcript)
    const input = loop(transcript, messages)
    expect(input.previous).toBeTruthy()
    releaseSession(input.previous!)
    const calls: string[] = []
    expect(await runNative('loop', input, method => calls.push(method))).toEqual({ miss: true })
    expect(calls).toEqual([])
    transcript.finish()
    const retry = loop(transcript, messages)
    expect(retry.previous).toBeUndefined()
    expect(retry.context.messages).toEqual({ keep: 0, append: [0, 1] })
    expect(retry.additions?.values).toEqual(messages)
  })
})

describe('restored transcript prefix', () => {
  function seed(messages: object[]) {
    const transcript = Transcript.restored('snapshot', messages.length, JSON.stringify(messages))
    expect(transcript.begin().previous).toBe('snapshot')
    return transcript
  }

  it('preserves registered suffix indices on an in-place edit and subsequent truncation', () => {
    const messages = [user('a'), user('b')]
    const transcript = seed(messages)
    const tail = user('tail')
    transcript.register(2, tail)
    expect(transcript.project([...messages, tail], true)).toEqual({ keep: 2, append: [2] })
    expect(transcript.additions()).toBeUndefined()
    messages[1]!.content[0]!.text = 'edit'
    expect(transcript.project([...messages, tail], true)).toEqual({ keep: 1, append: [3, 2] })
    expect(transcript.additions()?.values).toEqual([user('edit')])
    expect(transcript.read(1)).toEqual(user('b'))
    expect(transcript.read(2)).toEqual(tail)
    expect(transcript.project(messages.slice(0, 1), true)).toEqual({ keep: 1, append: [] })
    expect(transcript.project([...messages, tail])).toEqual({ keep: 1, append: [3, 2] })
  })

  it('isolates a temporary provider edit from the committed prefix', () => {
    const messages = [user('a'), user('b')]
    const transcript = seed(messages)
    expect(transcript.project([user('overlay'), user('b')])).toEqual({ keep: 0, append: [2, 1] })
    expect(transcript.project(messages)).toEqual({ keep: 2, append: [] })
    expect(transcript.additions()?.values).toEqual([user('overlay')])
  })

  it('expands duplicate values by index when the restored branch is shortened', () => {
    const messages = [user('x'), user('x'), user('y')]
    const transcript = seed(messages)
    expect(transcript.project(messages, true)).toEqual({ keep: 3, append: [] })
    expect(transcript.project([user('x')], true)).toEqual({ keep: 1, append: [] })
    expect(transcript.project(messages)).toEqual({ keep: 1, append: [0, 2] })
    expect(transcript.read(1)).toEqual(user('x'))
    expect(transcript.additions()).toBeUndefined()
  })

  it('drops restored and pending entries after an interrupted run', () => {
    const transcript = seed([user('old')])
    transcript.encode([user('pending')])
    transcript.finish()
    expect(() => transcript.read(0)).toThrow('Unknown transcript reference')
    expect(transcript.begin().previous).toBeUndefined()
    expect(transcript.project([user('fresh')])).toEqual({ keep: 0, append: [0] })
    expect(transcript.additions()?.values).toEqual([user('fresh')])
  })
})
