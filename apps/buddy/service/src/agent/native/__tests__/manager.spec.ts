import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureNativeManager, getNativeJournal, InvalidSessionJournalError, NativeSessionManager, projectNativeSession } from '../manager'

const directories: string[] = []

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'buddy-native-manager-'))
  directories.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

function user(content: string) {
  return { role: 'user' as const, content, timestamp: 123 }
}

describe('native journal adapter', () => {
  it('links a memory batch and preserves the same order when reopening a file-backed journal', async () => {
    const cwd = await directory()
    const drafts = [
      { type: 'model_change', provider: 'fixture', modelId: 'small' },
      { type: 'thinking_level_change', thinkingLevel: 'off' },
      { type: 'message', message: user('hello') },
    ] as const
    const memory = NativeSessionManager.inMemory(cwd)
    const entries = memory.appendBatch(drafts)
    expect(entries).toMatchObject(drafts)
    expect(entries.map(entry => entry.parentId)).toEqual([null, entries[0]!.id, entries[1]!.id])
    expect(memory.getBranch()).toEqual(entries)
    const file = NativeSessionManager.create(cwd, cwd)
    const stored = file.appendBatch(drafts)
    const restored = NativeSessionManager.open(file.getSessionFile()!, cwd, cwd)
    expect(restored.getBranch()).toEqual(stored)
    expect(restored.buildSessionContext()).toEqual(memory.buildSessionContext())
  })

  it('matches Pi projection on a selected branch with edits, metadata, compaction and a branch summary', () => {
    const manager = NativeSessionManager.inMemory()
    const root = manager.appendCustomEntry('root')
    manager.appendModelChange('provider', 'model')
    manager.appendThinkingLevelChange('medium')
    const message = manager.appendMessage(user('before'))
    manager.appendCustomMessageEntry('extension', 'private', false, { n: 1 })
    manager.appendContextEdit(message, { content: 'edited' })
    manager.appendCompaction('summary', message, 123)
    const checkpoint = manager.appendMessage(user('keep'))
    manager.appendMessage(user('sibling'))
    manager.branchWithSummary(checkpoint, 'moved')
    manager.appendLabelChange(message, 'label')
    manager.appendSessionInfo('  title\r\nline  ')
    const tip = manager.getLeafId()!
    manager.branch(root)
    manager.appendMessage(user('other'))
    manager.branch(tip)

    const pi = SessionManager.inMemory(manager.getCwd(), undefined, structuredClone([manager.getHeader()!, ...manager.getEntries()]))
    pi.branch(tip)
    expect(manager.getBranch()).toEqual(pi.getBranch())
    expect(manager.buildContextEntries()).toEqual(pi.buildContextEntries())
    expect(manager.buildSessionProjection()).toEqual(pi.buildSessionProjection())
    expect(manager.getTree()).toEqual(pi.getTree())
    expect(manager.getSessionName()).toBe('title line')
    expect(manager.getLabel(message)).toBe('label')
    expect(manager.getBranch('unknown')).toEqual([])
    expect(manager.buildSessionContext().messages).not.toContainEqual(user('other'))
  })

  it('protects shared entry identities without changing the original input', () => {
    const manager = NativeSessionManager.inMemory()
    const input = user('original')
    const id = manager.appendMessage(input)
    const entry = manager.getEntry(id)
    input.content = 'external mutation'
    expect(manager.getBranch()[0]).toBe(entry)
    expect(manager.getLeafEntry()).toBe(entry)
    expect(manager.buildSessionProjection().entries[0]?.sourceEntry).toBe(entry)
    expect(Object.isFrozen(manager.buildSessionContext().messages[0])).toBe(true)
    expect(manager.buildSessionContext().messages).toEqual([user('original')])
    manager.getEntries().splice(0)
    expect(manager.getEntryCount()).toBe(1)
    expect(manager.getEntry(id)).toBe(entry)
  })

  it('reuses frozen selection views and invalidates them on appends, edits and branch changes', () => {
    const manager = NativeSessionManager.inMemory()
    const id = manager.appendMessage(user('first'))
    manager.appendContextEdit(id, { content: 'edited' })
    const calls = vi.spyOn(getNativeJournal(manager)!, 'call')
    const projection = manager.buildSessionProjection()
    expect(Object.isFrozen(projection.messages[0])).toBe(true)
    projection.messages.splice(0)
    projection.entries[0]!.messages.splice(0)
    manager.getBranch().splice(0)
    expect(manager.getBranch()).toHaveLength(2)
    expect(manager.buildSessionContext().messages).toEqual([user('edited')])
    expect(manager.buildContextEntries()).toHaveLength(2)
    expect(manager.buildSessionProjection().entries[0]!.messages).toEqual([user('edited')])
    expect(calls.mock.calls.filter(([op]) => op === 'projection')).toHaveLength(1)
    expect(calls.mock.calls.filter(([op]) => op === 'ancestors')).toHaveLength(1)

    manager.appendMessage(user('second'))
    expect(manager.getBranch()).toHaveLength(3)
    expect(manager.buildSessionContext().messages).toEqual([user('edited'), user('second')])
    manager.branch(id)
    expect(manager.getBranch()).toHaveLength(1)
    expect(manager.buildSessionContext().messages).toEqual([user('first')])
    manager.appendContextEdit(id, null)
    expect(manager.buildSessionContext().messages).toEqual([])
    manager.resetLeaf()
    expect(manager.getBranch()).toEqual([])
    expect(manager.buildContextEntries()).toEqual([])
  })

  it('reads post-compaction usage from the same selected branch as the preview', () => {
    const manager = NativeSessionManager.inMemory()
    const root = manager.appendMessage(user('keep'))
    manager.appendCompaction('summary', root, 42)
    expect(projectNativeSession(manager)).toEqual({
      branch: manager.getBranch(),
      messages: manager.buildSessionContext().messages,
      unknownUsage: true,
    })
    manager.branch(root)
    expect(projectNativeSession(manager)).toEqual({
      branch: [manager.getEntry(root)],
      messages: [user('keep')],
      unknownUsage: false,
    })
    expect(projectNativeSession(SessionManager.inMemory())).toBeUndefined()
  })

  it('adopts staged and persisted Pi sessions with the selected cursor', async () => {
    const cwd = await directory()
    const pi = SessionManager.create(cwd, cwd)
    const id = pi.appendModelChange('provider', 'model')
    const path = pi.getSessionFile()!
    const native = ensureNativeManager(pi)
    expect(ensureNativeManager(native)).toBe(native)
    expect(getNativeJournal(native)).toBeDefined()
    expect(native.getLeafId()).toBe(id)
    expect(existsSync(path)).toBe(false)
    native.appendMessage(user('first'))
    native.sync()
    const reopened = SessionManager.open(path, cwd)
    reopened.branch(id)
    const selected = ensureNativeManager(reopened)
    const child = selected.appendMessage(user('selected'))
    expect(selected.getEntry(child)?.parentId).toBe(id)
    expect(SessionManager.open(path).buildSessionContext().messages).toEqual([user('selected')])
  })

  it('replaces an idle journal without detaching the hosted session driver', async () => {
    const cwd = await directory()
    const manager = NativeSessionManager.create(cwd, cwd)
    const driver = getNativeJournal(manager)!.driver
    const file = manager.getSessionFile()!
    const id = manager.appendMessage(user('first'))
    expect(manager.getEntry(id)).toBeDefined()
    manager.newSession({ id: 'next' })
    expect(manager.getSessionId()).toBe('next')
    expect(manager.getEntries()).toEqual([])
    expect(getNativeJournal(manager)?.driver).toBe(driver)
    manager.setSessionFile(file)
    expect(getNativeJournal(manager)?.driver).toBe(driver)
    expect(manager.getLeafId()).toBe(id)
    expect(manager.buildSessionContext().messages).toEqual([user('first')])
    expect(() => manager.setSessionFile(join(cwd, 'missing.jsonl'))).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(manager.getSessionFile()).toBe(file)
    expect(manager.getLeafId()).toBe(id)
  })

  it('isolates an in-memory preview without repairing or migrating the source on disk', async () => {
    const cwd = await directory()
    const path = join(cwd, 'old.jsonl')
    const original = NativeSessionManager.inMemory(cwd)
    original.appendMessage(user('original'))
    const content = [{ ...original.getHeader(), version: 2 }, ...original.getEntries()].map(entry => JSON.stringify(entry)).join('\n')
    await writeFile(path, content)
    const preview = NativeSessionManager.snapshot(path)
    expect(preview.isPersisted()).toBe(false)
    expect(preview.getSessionFile()).toBeUndefined()
    expect(preview.getHeader()?.version).toBe(3)
    preview.appendMessage(user('preview'))
    preview.sync()
    expect(await readFile(path, 'utf8')).toBe(content)
  })

  it('validates and commits imports as one batch without moving the selected branch', async () => {
    const cwd = await directory()
    const manager = NativeSessionManager.create(cwd, cwd)
    const root = manager.appendMessage(user('original'))
    const path = manager.getSessionFile()!
    const entry = manager.getEntry(root)!
    const imported: SessionEntry = { ...entry, id: 'imported', parentId: root }
    const before = await readFile(path)
    expect(() => manager.importEntries([imported, imported])).toThrow(InvalidSessionJournalError)
    expect(await readFile(path)).toEqual(before)
    expect(manager.getEntries()).toHaveLength(1)
    manager.importEntries([imported])
    expect(manager.getLeafEntry()).toBe(entry)
    expect(manager.getChildren(root)).toEqual([imported])
    expect(SessionManager.open(path).getEntry(imported.id)).toEqual(imported)
  })

  it('maps write conflicts without publishing a rejected entry', async () => {
    const cwd = await directory()
    const manager = NativeSessionManager.create(cwd, cwd)
    const id = manager.appendMessage(user('initial'))
    const path = manager.getSessionFile()!
    const concurrent = NativeSessionManager.open(path)
    concurrent.appendMessage(user('accepted'))
    expect(() => manager.appendMessage(user('rejected'))).toThrow(expect.objectContaining({ code: 'ESTALE', path, syscall: 'write' }))
    expect(manager.getLeafId()).toBe(id)
    expect(manager.getEntryCount()).toBe(1)
    expect(await readFile(path, 'utf8')).not.toContain('rejected')
  })
})

describe('native stored session views', () => {
  function snapshot() {
    const source = NativeSessionManager.inMemory()
    const root = source.appendCustomEntry('example', { name: '测试' })
    const left = source.appendMessage(user('left'))
    source.branch(root)
    const right = source.appendMessage(user('right 🧭'))
    const bytes = new TextEncoder().encode(JSON.stringify([source.getHeader(), ...source.getEntries()]))
    const manager = NativeSessionManager.stored(undefined, bytes)
    bytes.fill(0)
    return { manager, root, left, right }
  }

  it('loads only requested branch entries and preserves identities across full and partial views', () => {
    const { manager, root, left, right } = snapshot()
    const calls = vi.spyOn(getNativeJournal(manager)!, 'call')
    expect(NativeSessionManager.hasMessages(manager)).toBe(true)
    expect(NativeSessionManager.customEntries(manager, 'example')).toEqual([manager.getEntry(root)])
    const branch = manager.getBranch()
    expect(branch.map(entry => entry.id)).toEqual([root, right])
    expect(manager.buildSessionContext().messages).toEqual([user('right 🧭')])
    expect(calls.mock.calls.filter(([op]) => op === 'rows').map(([, data]) => data)).toEqual(['[0]', '[2]'])
    expect(manager.getEntry(left)).toBe(manager.getEntries()[1])
    expect(branch[1]).toBe(manager.getEntries()[2])
    expect(manager.getEntry('missing')).toBeUndefined()
    expect(manager.getBranch('missing')).toEqual([])
  })

  it('sends the previous leaf for appends and rebuilds on a different selection', () => {
    const { manager, left } = snapshot()
    const calls = vi.spyOn(getNativeJournal(manager)!, 'call')
    const before = manager.buildSessionContext()
    const branch = manager.getBranch()
    manager.appendMessage(user('more'))
    const projected = manager.buildSessionProjection()
    expect(projected.messages).toEqual([user('right 🧭'), user('more')])
    expect(projected.messages[0]).toBe(before.messages[0])
    expect(manager.getBranch()).toHaveLength(3)
    expect(branch).toHaveLength(2)
    for (const kind of ['projection', 'ancestors']) {
      const changes = calls.mock.calls.filter(([op]) => op === kind)
      expect(JSON.parse(changes.at(-1)![1]!)).toEqual({ previous: 2 })
    }
    manager.branch(left)
    expect(manager.buildSessionContext().messages).toEqual([user('left')])
    manager.newSession()
    manager.appendMessage(user('clean'))
    expect(manager.buildSessionContext().messages).toEqual([user('clean')])
  })

  it('does not publish a projection or rows from a failed SQLite callback', () => {
    const source = NativeSessionManager.inMemory()
    source.appendMessage(user('stable'))
    const manager = NativeSessionManager.stored(undefined, JSON.stringify([source.getHeader(), ...source.getEntries()]), {
      conversationId: 'c',
      threadId: 't',
      locator: 'sqlite:session:test',
      persist: () => { throw new Error('commit refused') },
    })
    const original = manager.buildSessionContext().messages[0]
    const branch = manager.getBranch()
    expect(() => manager.appendMessage(user('uncommitted'))).toThrow('commit refused')
    expect(manager.getBranch()).toEqual(branch)
    expect(manager.buildSessionContext().messages[0]).toBe(original)
    expect(manager.getEntries()).toHaveLength(1)
  })

  it('rejects missing headers, invalid UTF-8, duplicate and invalid row selections', () => {
    expect(() => NativeSessionManager.stored(undefined, '[]')).toThrow(InvalidSessionJournalError)
    expect(() => NativeSessionManager.stored(undefined, Uint8Array.of(0xFF))).toThrow()
    const { manager } = snapshot()
    const journal = getNativeJournal(manager)!
    expect(() => journal.call('rows', '[0,0]')).toThrow()
    expect(() => journal.call('rows', '[3]')).toThrow()
    expect(manager.getEntryCount()).toBe(3)
  })
})
