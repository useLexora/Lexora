import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalSpaceDirectoryPage, SpaceFilesChange } from '@buddy-shared/spaces/spaceFileApi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { useWorkspaceDirectories } from '../useWorkspaceDirectories'

const scopes: ReturnType<typeof effectScope>[] = []
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }))
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.useRealTimers()
})
const target = { spaceId: 'space', directoryId: 'dir', revision: 1, path: '' }
function page(name: string, version: string | undefined, nextCursor: string | null = null): LocalSpaceDirectoryPage {
  return { entries: [{ kind: 'file', path: name, name, unavailable: false }], nextCursor, version }
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
function fixture() {
  const scope = effectScope()
  scopes.push(scope)
  const ready = shallowRef(true)
  const listeners = new Set<(event: SpaceFilesChange) => void>()
  const api = {
    listDirectory: vi.fn<LocalChatApi['spaces']['listDirectory']>().mockResolvedValue(page('initial', 'v1')),
    revalidateDirectories: vi.fn<LocalChatApi['spaces']['revalidateDirectories']>().mockResolvedValue({ changed: [] }),
    fileHistory: vi.fn<LocalChatApi['spaces']['fileHistory']>().mockResolvedValue([]),
    onFilesChanged: (listen: (event: SpaceFilesChange) => void) => {
      listeners.add(listen)
      return () => listeners.delete(listen)
    },
  }
  const model = scope.run(() => useWorkspaceDirectories(api, ready))!
  const source = model.acquire(target)
  const change = (directories: string[]) => {
    for (const listen of listeners)
      listen({ kind: 'changed', spaceId: 'space', directoryId: 'dir', directoryRevision: 1, revision: 1, operationId: '', directories })
  }
  return { model, api, ready, source, change }
}

describe('directory listing and recovery', () => {
  it.each(['v2', undefined])('restarts a multi-page listing when the continuation version is %s instead of v1', async (version) => {
    const { api, source } = fixture()
    api.listDirectory.mockResolvedValueOnce(page('discard', 'v1', 'cursor')).mockResolvedValueOnce(page('never', version)).mockResolvedValueOnce(page('final', 'v3'))
    source.request([''])
    await tick()
    expect(api.listDirectory.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'cursor', undefined])
    expect(source.entry('')?.nodes?.map(node => node.key)).toEqual(['final'])
    expect(source.entry('')?.version).toBe('v3')
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
  })

  it('bounds expired cursor retries, preserves the previous complete snapshot, and recovers from an explicit reload', async () => {
    const { source, api, change } = fixture()
    source.request([''])
    await tick()
    api.listDirectory.mockClear()
    for (let attempt = 0; attempt < 2; attempt++)
      api.listDirectory.mockResolvedValueOnce(page('partial', 'v2', 'next')).mockRejectedValueOnce({ code: 'CURSOR_EXPIRED' })
    change([''])
    await tick(250)
    expect(api.listDirectory).toHaveBeenCalledTimes(4)
    expect(source.entry('')?.failed).toBe(true)
    expect(source.entry('')?.nodes?.[0]?.key).toBe('initial')
    api.listDirectory.mockResolvedValueOnce(page('recovered', 'v3'))
    await source.refresh()
    expect(source.entry('')?.nodes?.[0]?.key).toBe('recovered')
    expect(source.entry('')?.failed).toBe(false)
  })

  it('withdraws the temporary first page after cursor expiration, even if restarting the listing fails', async () => {
    const { api, source } = fixture()
    const next = Promise.withResolvers<LocalSpaceDirectoryPage>()
    const restart = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockResolvedValueOnce(page('temporary', 'v1', 'cursor')).mockReturnValueOnce(next.promise).mockReturnValueOnce(restart.promise)
    source.request([''])
    await tick()
    expect(source.entry('')?.nodes?.[0]?.key).toBe('temporary')
    next.reject({ code: 'CURSOR_EXPIRED' })
    await tick()
    expect(source.entry('')?.nodes).toBeUndefined()
    restart.reject(new Error('offline'))
    await tick()
    expect(source.entry('')?.nodes).toBeUndefined()
    expect(source.entry('')?.failed).toBe(true)
    expect(api.fileHistory).not.toHaveBeenCalled()
  })

  it('does not publish an invalidated page and schedules one follow-up if changes arrive during a read', async () => {
    const { api, source, change } = fixture()
    source.request([''])
    await tick()
    const read = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockClear().mockReturnValueOnce(read.promise).mockResolvedValueOnce(page('current', 'v3'))
    change([''])
    await tick(250)
    change([''])
    change([''])
    await tick(250)
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
    read.resolve(page('outdated', 'v2', 'must-not-continue'))
    await tick()
    expect(api.listDirectory.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, undefined])
    expect(source.entry('')?.nodes?.[0]?.key).toBe('current')
    expect(source.entry('')?.failed).toBe(false)
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
  })

  it('keeps old unversioned pages compatible, checks only after a long absence and never polls', async () => {
    const { api, source, model } = fixture()
    api.listDirectory.mockResolvedValueOnce(page('one', undefined, 'legacy')).mockResolvedValueOnce(page('two', undefined)).mockResolvedValue(page('updated', undefined))
    source.request([''])
    await tick()
    expect(source.entry('')?.nodes?.map(node => node.key)).toEqual(['one', 'two'])
    api.listDirectory.mockClear()
    await tick(300000)
    model.check(Date.now() - 500)
    await tick()
    expect(api.listDirectory).not.toHaveBeenCalled()
    model.check(Date.now() - 30000)
    await tick()
    expect(api.revalidateDirectories).not.toHaveBeenCalled()
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
    expect(source.entry('')?.nodes?.[0]?.key).toBe('updated')
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
  })

  it('limits each validation batch to 128 items and falls back to listing only an unconfirmed batch', async () => {
    const { api, source, model } = fixture()
    const paths = ['', ...Array.from({ length: 129 }, (_, i) => `dir${i}`)]
    source.request(paths)
    await tick(31000)
    api.listDirectory.mockClear()
    api.revalidateDirectories.mockResolvedValueOnce({ changed: [] }).mockRejectedValueOnce(new Error('no confirmation'))
    model.check(Date.now() - 30000)
    await tick()
    expect(api.revalidateDirectories.mock.calls.map(([input]) => input.directories.length)).toEqual([128, 2])
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(paths.slice(-2))
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
  })

  it('limits concurrent cursor chains across bindings and skips queued work for hidden views', async () => {
    const { model, api, source } = fixture()
    const other = model.acquire({ ...target, directoryId: 'other' })
    const last = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockImplementation(async input => input.cursor ? last.promise : page('one', 'v1', 'next'))
    source.request(['', 'a', 'b', 'c', 'd', 'e'])
    other.request(['', 'a'])
    await tick()
    expect(api.listDirectory.mock.calls.filter(([input]) => !input.cursor)).toHaveLength(4)
    expect(api.listDirectory.mock.calls.filter(([input]) => input.cursor)).toHaveLength(4)
    source.request([])
    last.resolve(page('two', 'v1'))
    await tick()
    expect(api.listDirectory.mock.calls.some(([input]) => ['d', 'e'].includes(input.path))).toBe(false)
    expect(other.entry('a')?.nodes?.map(node => node.key)).toEqual(['one', 'two'])
  })

  it('bounds inactive snapshots by both directory count and entry count, and releases the root with its last view', async () => {
    const { source, api, model } = fixture()
    const paths = Array.from({ length: 33 }, (_, i) => `folder-${i}`)
    source.request(['', ...paths])
    await tick()
    source.request([''])
    expect(source.entry(paths[0]!)).toBeUndefined()
    expect(source.entry(paths[1]!)?.complete).toBe(true)
    api.listDirectory.mockImplementation(async ({ cursor }) => {
      const n = Number(cursor ?? 0)
      return { entries: Array.from({ length: 250 }, (_, i) => ({ path: `large/${n}-${i}`, name: `${n}-${i}`, kind: 'file' as const, unavailable: false })), nextCursor: n < 16 ? String(n + 1) : null, version: 'large' }
    })
    source.request(['', 'large'])
    await tick()
    expect(source.entry('large')?.nodes).toHaveLength(4250)
    source.request([''])
    expect(source.entry('large')).toBeUndefined()
    expect(source.entry('')?.complete).toBe(true)
    source.dispose()
    expect(model.visible.value).toBe(0)
    expect(source.entry('')).toBeUndefined()
  })
})
