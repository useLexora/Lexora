import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { SpaceFilesChange } from '@buddy-shared/spaces/spaceFileApi'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkbenchStateStore } from '@buddy-electron/main/workbench/WorkbenchStateStore'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computed, effectScope, nextTick, shallowRef } from 'vue'
import { useContextPanelSync } from '@/app/bootstrap/useContextPanelSync'
import { useWorkspaceDirectories } from '@/modules/files'
import { createTaskPanel } from '@/modules/tasks/state/context-panel/__tests__/contextPanelFixture'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { WorkbenchPersistence } from '@/workbench/services/WorkbenchPersistence'
import { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { useWorkspaceFilePreview } from '../useWorkspaceFilePreview'

const now = '2026-09-10T00:00:00.000Z'
const space: LocalSpace = {
  id: 'space',
  name: 'Files',
  icon: 'folder',
  iconColor: 'default',
  memoryScope: 'space_only',
  activeRunCount: 0,
  additionalDirectories: [],
  revokedAt: null,
  createdAt: now,
  updatedAt: now,
  primaryDirectory: { id: 'dir', spaceId: 'space', root: '/fixture', canonicalRoot: '/fixture', revision: 1, accessGrantedAt: now, resourcesTrustedAt: now, revokedAt: null, createdAt: now, updatedAt: now },
}

async function profile() {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-tree-test-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function start(directory: string) {
  const scope = effectScope()
  const store = new WorkbenchStateStore(directory)
  const controller = new WorkbenchController(new ContributionRegistry())
  const copies = new WorkingCopyService({ read: vi.fn(), save: vi.fn() })
  const persistence = new WorkbenchPersistence({ read: () => store.read(), write: (state, options) => store.write(state, options?.resetRecovery) }, controller, copies, vi.fn())
  onTestFinished(async () => {
    scope.stop()
    await persistence.dispose()
    await copies.dispose()
    await controller.dispose()
    controller.registry.dispose()
  })
  await persistence.restore()
  const panel = createTaskPanel({ spaces: shallowRef([space]) })
  panel.restoreSnapshot(controller.layout.auxiliary.context)
  scope.run(() => useContextPanelSync({ controller, initialized: true }, panel))
  let roots = ['src', 'lib', 'private', 'unopened']
  let notify: ((event: SpaceFilesChange) => void) | undefined
  const listDirectory = vi.fn(async ({ path }: { path: string }) => ({
    entries: path
      ? [{ name: 'doc.txt', kind: 'file' as const, path: `${path}/doc.txt`, unavailable: false }]
      : roots.map(name => ({ name, kind: 'directory' as const, path: name, unavailable: name === 'private' })),
    nextCursor: null,
  }))
  const directories = scope.run(() => useWorkspaceDirectories({
    listDirectory,
    fileHistory: async () => [],
    revalidateDirectories: vi.fn(),
    onFilesChanged(listener) {
      notify = listener
      return () => notify = undefined
    },
  }, shallowRef(true)))!
  function changeRoots(names: string[]) {
    roots = names
    notify?.({ kind: 'changed', spaceId: 'space', directoryId: 'dir', directoryRevision: 1, revision: 1, operationId: 'move', directories: [''] })
  }
  function show() {
    const id = panel.activeTab.value!.id
    const selected = computed(() => {
      const tab = panel.activeTab.value
      return tab?.kind === 'files' && tab.id === id ? tab : null
    })
    const preview = scope.run(() => useWorkspaceFilePreview(selected, directories, panel.hasTab, panel.updateTreeView))!
    preview.show()
    return preview.current.value!
  }
  await nextTick()
  return { panel, controller, persistence, listDirectory, show, changeRoots }
}

it('round trips two independent views of one binding through a real workbench file, without nodes, search input or comparisons', async () => {
  const directory = await profile()
  const first = await start(directory)
  first.panel.openFiles(space.id)
  const files = first.show()
  files.expandedKeys = ['src', 'missing', 'private', 'missing/nested']
  await vi.waitFor(() => expect(files.anchorReady && files.expandedKeys).toEqual(['src']))
  files.treeWidth = 321
  files.anchor = { key: 'src/doc.txt', offset: 7 }
  first.panel.openFiles(space.id)
  const search = first.show()
  search.search.query = 'transient query'
  search.sidebar = 'search'
  search.treeVisible = false
  search.treeWidth = 191
  first.panel.selectComparison(search.id, { viewId: 'git', key: 'before', path: 'src/doc.txt', label: 'File', result: { before: 'transient diff', after: '' }, group: 'extension' })
  first.panel.flushTreeViews()
  await nextTick()
  await first.persistence.flush()
  await first.persistence.dispose()
  const serialized = await readFile(join(directory, 'workbench.json'), 'utf8')
  expect(serialized).not.toMatch(/unopened|private|transient|comparisons|missing|nodes|loadingKeys/)
  const second = await start(directory)
  expect(second.panel.allTabs.value.map(tab => tab.id)).toEqual([files.id, search.id])
  expect(second.show()).toMatchObject({ id: search.id, sidebar: 'search', treeVisible: false, treeWidth: 191, expandedKeys: [], anchor: null, search: { query: '' } })
  await nextTick()
  expect(second.listDirectory).not.toHaveBeenCalled()
  second.panel.selectTab(files.id)
  const restored = second.show()
  await vi.waitFor(() => expect(restored.anchorReady).toBe(true))
  expect(restored).toMatchObject({ treeWidth: 321, treeVisible: true, sidebar: 'files', expandedKeys: ['src'], anchor: { key: 'src/doc.txt', offset: 7 } })
  expect(second.listDirectory.mock.calls.map(([target]) => target.path)).toEqual(['', 'src'])
})

it('coalesces scroll and resize before full snapshots and does not feed them back into directory loads', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const f = await start(await profile())
  f.panel.openFiles(space.id)
  const view = f.show()
  await vi.advanceTimersByTimeAsync(0)
  const snapshot = vi.spyOn(f.panel, 'snapshot')
  const before = f.controller.layoutRevision
  for (let i = 0; i < 100; i++) {
    view.anchor = { key: 'lib', offset: i % 24 }
    view.treeWidth = 200 + i
    await nextTick()
  }
  expect(snapshot).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(250)
  expect(snapshot).toHaveBeenCalledTimes(1)
  expect(f.controller.layoutRevision).toBe(before + 1)
  expect(f.controller.layout.auxiliary.context).toHaveProperty('tabs.0.treeView', { anchor: { key: 'lib', offset: 3 }, treeVisible: true, treeWidth: 299, expandedKeys: [], sidebar: 'files' })
  view.anchor = { key: 'lib', offset: 3 }
  await vi.advanceTimersByTimeAsync(500)
  expect(snapshot).toHaveBeenCalledTimes(1)
  expect(f.listDirectory).toHaveBeenCalledTimes(1)
})

it('remaps pending anchors and expanded folders with documents, including inactive tabs, and drops removed paths', async () => {
  const f = await start(await profile())
  f.panel.openFiles(space.id)
  const view = f.show()
  f.panel.selectFile(view.id, 'src/doc.txt')
  view.anchor = { key: 'src/doc.txt', offset: 8 }
  f.panel.updateFilePaths(view.id, path => path.replace(/^src/, 'lib'))
  await vi.waitFor(() => expect(view.anchorReady).toBe(true))
  expect(view).toMatchObject({ expandedKeys: ['lib'], anchor: { key: 'lib/doc.txt', offset: 8 } })
  expect(f.panel.activeTab.value).toMatchObject({ documents: ['lib/doc.txt'], target: { path: 'lib/doc.txt' }, treeView: { expandedKeys: ['lib'], anchor: view.anchor } })
  f.panel.openFiles(space.id)
  f.panel.updateFilePaths(view.id, path => path.replace(/^lib/, 'src'))
  f.panel.selectTab(view.id)
  expect(view).toMatchObject({ expandedKeys: ['src'], anchor: { key: 'src/doc.txt', offset: 8 } })
  f.panel.updateFilePaths(view.id, () => '')
  expect(view).toMatchObject({ expandedKeys: [], anchor: null })
  expect(f.panel.snapshot().tabs[0]).toMatchObject({ documents: [], treeView: { expandedKeys: [], anchor: null } })
})

it('keeps a renamed folder expanded when the binding event arrives after the tab was remapped', async () => {
  const f = await start(await profile())
  f.panel.openFiles(space.id)
  const view = f.show()
  view.expandedKeys = ['src']
  view.anchor = { key: 'src/doc.txt', offset: 6 }
  await vi.waitFor(() => expect(view.anchorReady).toBe(true))
  f.panel.updateFilePaths(view.id, path => path.replace(/^src/, 'renamed'))
  await nextTick()
  f.changeRoots(['renamed'])
  await vi.waitFor(() => expect(view.nodes[0]?.key).toBe('renamed'))
  await vi.waitFor(() => expect(view.nodes[0]?.children?.[0]?.key).toBe('renamed/doc.txt'))
  expect(f.panel.activeTab.value).toMatchObject({ treeView: { expandedKeys: ['renamed'], anchor: { key: 'renamed/doc.txt', offset: 6 } } })
})

it('lets an explicit location override a hidden sidebar and stale anchor without losing the newly expanded ancestors', async () => {
  const f = await start(await profile())
  f.panel.restoreTab({ kind: 'files', id: 'reveal', scope: 'draft:draft-new', rootName: 'fixture', target: { spaceId: 'space', directoryId: 'dir', revision: 1, path: '' }, treeTarget: { kind: 'file', path: 'src/doc.txt' }, treeView: { treeVisible: false, sidebar: 'search', anchor: { key: 'lib', offset: 4 } } })
  const view = f.show()
  expect(view).toMatchObject({ treeVisible: true, sidebar: 'files', expandedKeys: ['src'], anchor: null })
  await vi.waitFor(() => expect(view.anchorReady).toBe(true))
  expect(view.pendingReveal?.path).toBe('src/doc.txt')
  view.pendingReveal = undefined
  view.anchor = { key: 'lib', offset: 9 }
  f.panel.openFiles(space.id)
  f.panel.selectTab(view.id)
  expect(view.expandedKeys).toEqual(['src'])
  expect(view.pendingReveal).toBeUndefined()
  expect(view.anchor).toEqual({ key: 'lib', offset: 9 })
  expect(f.panel.snapshot().tabs[0]).not.toHaveProperty('treeTarget')
  f.panel.revealInTree(view.id, 'src/doc.txt', 'file')
  expect(view).toMatchObject({ pendingReveal: { path: 'src/doc.txt' }, anchor: null })
  view.treeVisible = false
  expect(f.panel.snapshot().tabs[0]).not.toHaveProperty('treeTarget')
})
