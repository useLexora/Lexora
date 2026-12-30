// @vitest-environment jsdom
import type { LocalSpaceDirectoryPage, SpaceFileOperation, SpaceFilesChange } from '@buddy-shared/spaces/spaceFileApi'
import type { WorkspaceFilesApi } from '../useWorkspaceFilePreview'
import type { TaskChatWorkspace, TaskResourcePanel } from '@/modules/tasks/contracts'
import type { TaskFilesContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { useContextResourceViews } from '../useContextResourceViews'

const scopes: ReturnType<typeof effectScope>[] = []
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }))
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.useRealTimers()
})

const target = { spaceId: 'space', directoryId: 'directory', revision: 1, path: '' }
const root = {
  version: 'r1',
  entries: ['src', 'other'].map(name => ({ name, path: name, kind: 'directory' as const, unavailable: false })),
  nextCursor: null,
}
const empty = { version: 'd1', entries: [], nextCursor: null }
function tab(id: string): TaskFilesContextTab {
  return { id, scope: 'task:test', kind: 'files', rootName: 'root', target }
}
async function tick(ms = 0) {
  await nextTick()
  await vi.advanceTimersByTimeAsync(ms)
}
function fixture() {
  const scope = effectScope()
  scopes.push(scope)
  const allTabs = shallowRef([tab('a'), tab('b')])
  const runtimeReady = shallowRef(true)
  const panel = {
    allTabs,
    hasTab: (id: string) => allTabs.value.some(tab => tab.id === id),
    groupOf: (id: string) => id,
    groupActiveTab: (id: string) => allTabs.value.find(tab => tab.id === id),
    runtimeGate: { canLoadFiles: () => true, runtimeReady },
  } as unknown as TaskResourcePanel
  const listeners = new Set<(event: SpaceFilesChange) => void>()
  const api = {
    fileHistory: vi.fn<WorkspaceFilesApi['fileHistory']>().mockResolvedValue([]),
    listDirectory: vi.fn<WorkspaceFilesApi['listDirectory']>(async ({ path }) => path ? empty : root),
    revalidateDirectories: vi.fn<WorkspaceFilesApi['revalidateDirectories']>().mockResolvedValue({ changed: [] }),
    onFilesChanged: vi.fn<WorkspaceFilesApi['onFilesChanged']>((listen) => {
      listeners.add(listen)
      return () => listeners.delete(listen)
    }),
  }
  const popup = new EventTarget() as Window
  const views = scope.run(() => useContextResourceViews(panel, { files: api } as unknown as TaskChatWorkspace['context'], () => [window, popup]))!
  const first = views.files('a')
  const second = views.files('b')
  const change = (input: Partial<SpaceFilesChange>) => {
    const event: SpaceFilesChange = { spaceId: 'space', directoryId: 'directory', directoryRevision: 1, revision: 1, operationId: '', kind: 'changed', ...input }
    for (const listen of listeners) listen(event)
  }
  const focus = () => {
    window.dispatchEvent(new Event('focus'))
    popup.dispatchEvent(new Event('focus'))
  }
  return { api, first, second, change, focus, allTabs, runtimeReady, listeners }
}

describe('workspace directory views', () => {
  it('shares a listing in progress, keeps expansion local and issues no requests on short switches or focus bursts', async () => {
    const { first, second, api, focus, allTabs, listeners } = fixture()
    const pending = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockReturnValueOnce(pending.promise)
    const hide = first.show()
    await tick()
    const hideSecond = second.show()
    await tick()
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
    expect(api.onFilesChanged.mock.invocationCallOrder[0]).toBeLessThan(api.listDirectory.mock.invocationCallOrder[0]!)
    expect(first.current.value!.loadingKeys.has('')).toBe(true)
    expect(second.current.value!.loadingKeys.has('')).toBe(true)
    pending.resolve(root)
    await tick()
    const view = first.current.value!
    view.expandedKeys = ['src']
    await tick()
    expect(view.nodes[0]?.children).toEqual([])
    expect(second.current.value!.nodes[0]?.children).toBeUndefined()
    second.current.value!.expandedKeys = ['src']
    await tick()
    expect(api.listDirectory.mock.calls.map(([item]) => item.path)).toEqual(['', 'src'])
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(1)
    api.fileHistory.mockClear()
    api.listDirectory.mockClear()
    hide()
    hideSecond()
    for (let i = 0; i < 8; i++) {
      const close = (i % 2 ? first : second).show()
      await tick(3000)
      focus()
      focus()
      await tick()
      close()
      await tick()
    }
    expect(api.listDirectory).not.toHaveBeenCalled()
    expect(api.fileHistory).not.toHaveBeenCalled()
    expect(api.revalidateDirectories).not.toHaveBeenCalled()
    allTabs.value = []
    await tick()
    expect(listeners.size).toBe(0)
    expect(first.current.value).toBeNull()
  })

  it('silently refreshes only visible changed parents without moving selection or the scroll anchor', async () => {
    const { first, api, change, allTabs } = fixture()
    first.show()
    allTabs.value = [{ ...tab('a'), target: { ...target, path: 'src/file.ts' } }, tab('b')]
    await tick()
    const view = first.current.value!
    view.anchor = { key: 'other', offset: 7 }
    const pending = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockClear().mockReturnValueOnce(pending.promise)
    api.fileHistory.mockClear()
    change({ paths: ['src/file.ts'] })
    change({ kind: 'saved', operationId: 'save' })
    change({ kind: 'conflict', operationId: 'conflict' })
    change({ kind: 'response-denied', operationId: 'denied' })
    change({ spaceId: 'elsewhere', directories: [''] })
    change({ directoryRevision: 2, directories: [''] })
    change({ directories: ['other'] })
    await tick(500)
    expect(api.listDirectory).not.toHaveBeenCalled()
    const before = view.nodes
    change({ directories: ['src'] })
    change({ directories: ['src', 'other'] })
    await tick(500)
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(['src'])
    expect(view.loadingKeys.size).toBe(0)
    expect(view.nodes).toBe(before)
    pending.resolve({ ...empty, version: 'd2', entries: [{ kind: 'file', name: 'new.ts', path: 'src/new.ts', unavailable: false }] })
    await tick()
    expect(view.nodes[0]?.children?.[0]?.key).toBe('src/new.ts')
    expect(view.anchor).toEqual({ key: 'other', offset: 7 })
    expect(view.target.path).toBe('src/file.ts')
    expect(view.expandedKeys).toEqual(['src'])
    expect(api.fileHistory).not.toHaveBeenCalled()
  })

  it('keeps a loaded empty root silent and only shows manual refresh feedback to its requester', async () => {
    const { first, second, api, change } = fixture()
    api.listDirectory.mockResolvedValue(empty)
    first.show()
    second.show()
    await tick()
    api.fileHistory.mockClear()
    const sync = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockReturnValueOnce(sync.promise)
    change({ directories: [''] })
    await tick(500)
    const view = first.current.value!
    expect(view.anchorReady).toBe(true)
    expect(view.nodes).toEqual([])
    expect(view.loadingKeys.size).toBe(0)
    expect(api.fileHistory).not.toHaveBeenCalled()
    const manual = first.refresh()
    await tick(500)
    expect(view.loadingKeys.has('')).toBe(true)
    expect(second.current.value!.loadingKeys.has('')).toBe(false)
    expect(api.listDirectory).toHaveBeenCalledTimes(2)
    sync.resolve(empty)
    await manual
    expect(view.loadingKeys.size).toBe(0)
  })

  it('coalesces focus across windows, validates after 30 seconds, and defers hidden changes until visible', async () => {
    const { first, api, change, focus } = fixture()
    const hide = first.show()
    await tick()
    const view = first.current.value!
    view.expandedKeys = ['src']
    await tick()
    api.listDirectory.mockClear()
    api.fileHistory.mockClear()
    await tick(120000)
    window.dispatchEvent(new Event('blur'))
    await tick(1000)
    focus()
    await tick()
    expect(api.revalidateDirectories).not.toHaveBeenCalled()
    expect(api.listDirectory).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('blur'))
    await tick(30000)
    const pending = Promise.withResolvers<{ changed: string[] }>()
    api.revalidateDirectories.mockReturnValueOnce(pending.promise)
    focus()
    await tick()
    focus()
    await tick()
    expect(api.revalidateDirectories).toHaveBeenCalledExactlyOnceWith({
      spaceId: 'space',
      directoryId: 'directory',
      revision: 1,
      directories: [{ path: '', version: 'r1' }, { path: 'src', version: 'd1' }],
    })
    pending.resolve({ changed: ['src'] })
    await tick()
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(['src'])
    hide()
    await tick()
    change({ directories: [''] })
    await tick(30001)
    focus()
    await tick()
    expect(api.revalidateDirectories).toHaveBeenCalledTimes(1)
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
    first.show()
    await tick()
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(['src', ''])
    expect(api.revalidateDirectories.mock.calls[1]![0].directories).toEqual([{ path: 'src', version: 'd1' }])
    expect(api.fileHistory).not.toHaveBeenCalled()
  })

  it('preserves a deep reveal across an asynchronous check of an older root snapshot', async () => {
    const { first, allTabs, api } = fixture()
    const hide = first.show()
    await tick()
    hide()
    await tick(31000)
    const pending = Promise.withResolvers<{ changed: string[] }>()
    api.revalidateDirectories.mockReturnValueOnce(pending.promise)
    allTabs.value = [{ ...tab('a'), treeTarget: { kind: 'directory', path: 'created/nested' } }]
    first.show()
    await tick()
    const view = first.current.value!
    expect(view.expandedKeys).toEqual(['created', 'created/nested'])
    expect(view.treeFailed).toBe(false)
    api.listDirectory.mockResolvedValueOnce({ ...root, version: 'r2', entries: [{ name: 'created', path: 'created', kind: 'directory', unavailable: false }] })
      .mockResolvedValueOnce({ ...empty, entries: [{ name: 'nested', path: 'created/nested', kind: 'directory', unavailable: false }] })
    pending.resolve({ changed: [''] })
    await tick()
    expect(view.nodes[0]?.children?.[0]?.children).toEqual([])
    expect(view.expandedKeys).toEqual(['created', 'created/nested'])
    expect(view.treeFailed).toBe(false)
  })

  it('reopens a healthy collapsed directory without listing and defers a dirty one until it is needed', async () => {
    const { first, api, change } = fixture()
    first.show()
    await tick()
    const view = first.current.value!
    view.expandedKeys = ['src']
    await tick(120000)
    api.listDirectory.mockClear()
    view.expandedKeys = []
    await tick(1000)
    view.expandedKeys = ['src']
    await tick()
    expect(view.nodes[0]?.children).toEqual([])
    expect(api.listDirectory).not.toHaveBeenCalled()
    expect(api.revalidateDirectories).not.toHaveBeenCalled()
    view.expandedKeys = []
    await tick()
    change({ directories: ['src'] })
    await tick(500)
    expect(api.listDirectory).not.toHaveBeenCalled()
    view.expandedKeys = ['src']
    await tick()
    expect(api.listDirectory.mock.calls.map(([input]) => input.path)).toEqual(['src'])
  })

  it.each(['event', 'receipt'])('discards a collapsed subtree on structural %s before a same-name directory can reopen', async (trigger) => {
    const { first, api, change } = fixture()
    const child = { name: 'deep', path: 'src/deep', kind: 'directory' as const, unavailable: false }
    const old = { name: 'old.txt', path: 'src/deep/old.txt', kind: 'file' as const, unavailable: false }
    api.listDirectory.mockImplementation(async ({ path }) => path === '' ? root : { ...empty, entries: [path === 'src' ? child : old] })
    first.show()
    await tick()
    const view = first.current.value!
    view.expandedKeys = ['src', 'src/deep']
    await tick()
    expect(view.nodes[0]?.children?.[0]?.children?.[0]?.key).toBe('src/deep/old.txt')
    view.expandedKeys = []
    await tick()
    api.listDirectory.mockClear()
    if (trigger === 'event')
      change({ paths: ['src', 'renamed'], directories: [''] })
    else
      first.mutation({ ...target, path: 'src', action: { kind: 'rename', destination: 'renamed' }, operationId: 'rename' })
    await tick(250)
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual([''])
    const reopen = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockReturnValueOnce(reopen.promise)
    view.expandedKeys = ['src', 'src/deep']
    await tick()
    expect(view.nodes[0]?.children).toBeUndefined()
    expect(view.source.entry('src/deep')).toBeUndefined()
    reopen.resolve(empty)
    await tick()
    expect(view.nodes[0]?.children).toEqual([])
    expect(view.expandedKeys).toEqual(['src'])
  })

  it('does not retry a removed expanded path or surface its superseded read error when its parent refreshes', async () => {
    const { first, api, change } = fixture()
    first.show()
    await tick()
    const view = first.current.value!
    const pending = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockClear().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(empty)
    view.expandedKeys = ['src']
    await tick()
    change({ paths: ['src'], directories: [''] })
    await tick(250)
    pending.reject(new Error('FILE_NOT_FOUND'))
    await tick()
    expect(view.treeFailed).toBe(false)
    expect(view.expandedKeys).toEqual([])
    expect(view.nodes).toEqual([])
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(['src', ''])
  })

  it('invalidates in-flight pages on disconnect and checks the currently visible binding on reconnect', async () => {
    const { first, second, api, change, runtimeReady, allTabs } = fixture()
    allTabs.value = [tab('a'), { ...tab('b'), target: { ...target, spaceId: 'other' } }]
    first.show()
    second.show()
    await tick()
    expect(api.listDirectory).toHaveBeenCalledTimes(2)
    const pending = Promise.withResolvers<LocalSpaceDirectoryPage>()
    api.listDirectory.mockClear().mockReturnValueOnce(pending.promise)
    change({ directories: [''] })
    await tick(200)
    runtimeReady.value = false
    pending.resolve({ ...empty, nextCursor: 'stale' })
    await tick()
    expect(first.current.value!.nodes).toHaveLength(2)
    expect(api.listDirectory).toHaveBeenCalledTimes(1)
    runtimeReady.value = true
    await tick()
    expect(api.listDirectory.mock.calls.map(([input]) => [input.spaceId, input.cursor])).toEqual([['space', undefined], ['space', undefined]])
    expect(api.revalidateDirectories.mock.calls.map(([input]) => input.spaceId)).toEqual(['other'])
    api.listDirectory.mockClear()
    change({})
    await tick(200)
    expect(api.listDirectory.mock.calls.map(([input]) => input.spaceId)).toEqual(['space'])
  })

  it('merges mutation receipts and operation events, retries history errors and keeps recovery records', async () => {
    const { first, second, api, change } = fixture()
    first.show()
    second.show()
    await tick()
    const view = first.current.value!
    view.expandedKeys = ['src', 'other']
    await tick()
    api.listDirectory.mockClear()
    api.fileHistory.mockClear().mockRejectedValueOnce(new Error('offline'))
    const input = { ...target, path: 'src/a', operationId: 'move', action: { kind: 'move' as const, destination: { ...target, path: 'other/a' } } }
    first.mutation(input)
    change({ operationId: 'move', directories: ['src', 'other'] })
    await tick(300)
    expect(api.listDirectory.mock.calls.map(([request]) => request.path)).toEqual(['src', 'other'])
    expect(api.fileHistory).toHaveBeenCalledTimes(1)
    expect(view.source.history.failed).toBe(true)
    const record: SpaceFileOperation = { operationId: 'move', kind: 'move', status: 'needs-recovery', error: null, createdAt: 0, updatedAt: 0, path: 'src/a', destination: 'other/a', temporaryPath: null, restorable: false }
    api.fileHistory.mockResolvedValueOnce([record, { ...record, operationId: 'done', status: 'applied' }])
    view.source.retryHistory()
    await tick(300)
    expect(view.source.history.failed).toBe(false)
    expect(second.current.value!.source.history.operations).toEqual([record])
    change({ operationId: 'confirmed', paths: ['src/a'] })
    await tick(250)
    first.mutation({ ...input, operationId: 'confirmed' })
    await tick(250)
    expect(view.source.history.operations).toEqual([])
    expect(api.fileHistory).toHaveBeenCalledTimes(3)
    expect(api.listDirectory).toHaveBeenCalledTimes(2)
  })
})
