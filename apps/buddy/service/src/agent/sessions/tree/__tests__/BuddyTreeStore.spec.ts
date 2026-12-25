import type { ExecutionThreadBinding } from '../../../../storage/threadBindingRepository'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getNativeJournal } from '../../../native/manager'
import { BuddyTreeStore } from '../BuddyTreeStore'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'buddy-tree-store-'))
  let binding: ExecutionThreadBinding | null = null
  const store = new BuddyTreeStore({
    conversationsDirectory: root,
    threads: {
      find: id => ({ id, conversationId: 'conversation', actorId: 'actor', kind: 'actor', createdAt: new Date().toISOString() }),
      findBinding: () => binding,
      bind(threadId, sessionFile, rootEntryId) {
        binding = { threadId, sessionFile, rootEntryId }
      },
    },
  })
  cleanups.push(async () => {
    store.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const open = () => store.open('conversation', root, 'thread')
  const journal = await open()
  const { manager } = journal
  const path = manager.getSessionFile()!
  return {
    journal,
    store,
    manager,
    path,
    open,
    unbind() { binding = null },
  }
}

describe('validated Buddy session journals', () => {
  it.each(['bound', 'unbound'])('decodes a %s journal in Rust and appends to the chosen branch', async (state) => {
    const { open, manager, unbind, path } = await fixture()
    const target = manager.appendCustomEntry('target', '分支')
    const sibling = manager.appendCustomEntry('sibling', 1)
    const targetLine = JSON.stringify(manager.getEntry(target))
    const siblingLine = JSON.stringify(manager.getEntry(sibling))
    if (state === 'unbound')
      unbind()

    const parse = vi.spyOn(JSON, 'parse')
    let resumed: SessionManager
    try {
      resumed = (await open()).manager
      expect(getNativeJournal(resumed)).toBeDefined()
      expect(resumed.getEntry(target)).toEqual(manager.getEntry(target))
      // Reopening loads only root metadata. Each requested row crosses once.
      const batches = () => parse.mock.calls.filter(([line]) => line.includes(targetLine) || line.includes(siblingLine))
      expect(batches()).toEqual([[`[${targetLine}]`]])
      expect(resumed.getEntry(sibling)).toEqual(manager.getEntry(sibling))
      expect(resumed.getEntries()).toEqual(manager.getEntries())
      expect(batches()).toEqual([[`[${targetLine}]`], [`[${siblingLine}]`]])
    }
    finally {
      parse.mockRestore()
    }
    resumed.branch(target)
    const id = resumed.appendCustomEntry('child', 2)
    const disk = SessionManager.open(path)
    expect(disk.getEntry(id)?.parentId).toBe(target)
    expect(disk.getEntries()).toHaveLength(4)
  })

  it('commits each checkpoint in one durable operation before notifying observers', async () => {
    const { manager, journal, store, path } = await fixture()
    const calls = vi.spyOn(getNativeJournal(manager)!, 'call')
    const observed: (string | undefined)[] = []
    store.onDidCommit((event) => {
      if (event.kind === 'checkpoint.committed')
        observed.push(SessionManager.open(path).getEntry(event.checkpointId)?.id)
    })
    const run = { id: 'run', branchId: 'main' }
    const id = journal.appendCheckpoint(run, 'before')
    expect(journal.appendCheckpoint(run, 'before')).toBe(id)
    expect(observed).toEqual([id])
    expect(manager.getLeafId()).toBe(journal.rootId)
    expect(calls.mock.calls.filter(([op]) => op === 'durable')).toHaveLength(1)
    expect(calls.mock.calls.some(([op]) => op === 'append' || op === 'sync')).toBe(false)
  })

  it('keeps a rejected checkpoint out of the index, cursor, file and commit events', async () => {
    const { manager, journal, store, open, path } = await fixture()
    const concurrent = await open()
    concurrent.manager.appendCustomEntry('concurrent')
    const original = await readFile(path)
    const commit = vi.fn()
    store.onDidCommit(commit)
    expect(() => journal.appendCheckpoint({ id: 'run', branchId: 'main' }, 'after'))
      .toThrow(expect.objectContaining({ code: 'SESSION_STORAGE_UNAVAILABLE' }))
    expect(commit).not.toHaveBeenCalled()
    expect(journal.findCheckpoint('run', 'after')).toBeUndefined()
    expect(manager.getLeafId()).toBe(journal.rootId)
    expect(manager.getEntries()).toHaveLength(1)
    expect(await readFile(path)).toEqual(original)
  })

  it('repairs a missing final newline before the next append', async () => {
    const { open, path } = await fixture()
    const content = await readFile(path, 'utf8')
    await writeFile(path, content.trimEnd())
    const { manager } = await open()
    const child = manager.appendCustomEntry('child', 1)
    expect(await readFile(path, 'utf8')).toBe(`${content}${JSON.stringify(manager.getEntry(child))}\n`)
  })

  it('upgrades an older header in place before resuming', async () => {
    const { open, path } = await fixture()
    const [header, ...rest] = (await readFile(path, 'utf8')).split('\n')
    await writeFile(path, [JSON.stringify({ ...JSON.parse(header!), version: 2 }), ...rest].join('\n'))
    const { manager } = await open()
    expect(manager.getSessionFile()).toBe(path)
    expect(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]!).version).toBe(3)
  })
})
