// @vitest-environment jsdom
import type { LocalSpaceDirectoryPage, SpaceFilesChange } from '@buddy-shared/spaces/spaceFileApi'
import type { WorkspaceFilesApi } from '../useWorkspaceFilePreview'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { TaskFilesContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { WorkbenchContext } from '@/workbench/browser/workbenchContext'
import { NDialogProvider, NMessageProvider } from 'naive-ui'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useWorkspaceDirectories } from '@/modules/files'
import { fileOperationsKey } from '@/modules/files/ui'
import { workbenchKey } from '@/workbench/browser/workbenchContext'
import DesktopFilesContextSurface from '../DesktopFilesContextSurface.vue'
import { useWorkspaceFilePreview } from '../useWorkspaceFilePreview'

vi.mock('naive-ui', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...await importOriginal<typeof import('naive-ui')>(),
    NVirtualList: defineComponent({
      props: ['items'],
      setup(props, { expose, slots }) {
        expose({ scrollTo: vi.fn() })
        return () => h('div', props.items.map((item: unknown) => slots.default?.({ item })))
      },
    }),
  }
})
vi.mock('@/modules/tasks/taskContext', () => ({ useTaskEnvironment: () => ({ remoteProgramTarget: () => undefined }) }))
vi.mock('@/platform/desktop/desktopCapabilities', () => ({ loadDesktopAppInfo: async () => ({ platform: 'linux' }) }))
vi.mock('@/workbench/browser/WorkbenchSurface.vue', () => ({ default: { props: ['viewId'], template: '<div :data-sidebar-view="viewId" />' } }))
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const empty = { entries: [], nextCursor: null, version: 'v1' }
const directory = { entries: [{ name: 'src', path: 'src', kind: 'directory' as const, unavailable: false }], nextCursor: null, version: 'v2' }

function mount(options: { sidebar?: string, restoredOwner?: string, launcher?: boolean } = {}) {
  const root = document.body.appendChild(document.createElement('div'))
  const tab = shallowRef<TaskFilesContextTab>({
    id: 'files',
    scope: 'task:test',
    rootName: 'project',
    kind: 'files',
    target: { path: '', revision: 1, directoryId: 'directory', spaceId: 'space' },
    treeView: { treeWidth: 240, treeVisible: true, expandedKeys: [], anchor: null, sidebar: options.sidebar ?? 'files' },
  })
  const first = Promise.withResolvers<LocalSpaceDirectoryPage>()
  let listen: (event: SpaceFilesChange) => void
  const api = {
    listDirectory: vi.fn<WorkspaceFilesApi['listDirectory']>().mockReturnValueOnce(first.promise).mockResolvedValue(empty),
    fileHistory: vi.fn<WorkspaceFilesApi['fileHistory']>().mockResolvedValue([]),
    revalidateDirectories: vi.fn(),
    onFilesChanged: (listener: (event: SpaceFilesChange) => void) => {
      listen = listener
      return () => {}
    },
  }
  const panel = { scope: shallowRef('task:test'), runtimeGate: { useFeatureGate: () => shallowRef() } } as unknown as TaskResourcePanel
  const launcher = { id: 'git.fixture', label: 'Git', command: 'fixture', target: 'files.sidebar' }
  const execute = vi.fn()
  const controller = {
    subscribe: () => () => {},
    registry: { launchers: options.launcher ? new Map([[launcher.id, launcher]]) : new Map() },
    commands: { isEnabled: () => true, execute },
    contextKeys: { snapshot: () => ({}) },
  }
  const views = options.restoredOwner ? { plugin: { id: 'plugin', state: { contextTabId: options.restoredOwner, sidebar: 'git.fixture' }, resource: { scheme: 'extension' } } } : {}
  const app = createApp({
    setup() {
      const directories = useWorkspaceDirectories(api, shallowRef(true))
      const filePreview = useWorkspaceFilePreview(tab, directories, () => true)
      const surface = () => h(DesktopFilesContextSurface, { tab: tab.value, panel, groupId: 'main', files: api as unknown as WorkspaceFilesApi, filePreview, language: 'zh-CN' })
      return () => h(NMessageProvider, null, { default: () => h(NDialogProvider, null, { default: surface }) })
    },
  })
  app.provide(workbenchKey, { controller, layout: shallowRef({ views }) } as unknown as WorkbenchContext)
  app.provide(fileOperationsKey, { environment: () => 'local', sameEnvironment: () => true, clipboard: shallowRef(null), execute: vi.fn() })
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  function change(path: string) {
    listen({ kind: 'changed', directoryId: 'directory', directoryRevision: 1, spaceId: 'space', operationId: '', revision: 1, directories: [path] })
  }
  return { first, tab, root, api, execute, change }
}

async function tick(ms = 0) {
  await nextTick()
  await vi.advanceTimersByTimeAsync(ms)
}

it('renders first load feedback but no root placeholder, spinner or row busy state during background updates', async () => {
  const { root, first, api, change } = mount()
  await tick(250)
  expect(root.querySelector('.desktop-file-loading [role="status"]')).not.toBeNull()
  const tree = root.querySelector('[role="tree"]')!
  expect(tree.getAttribute('aria-busy')).toBe('true')
  first.resolve(empty)
  await tick()
  const sync = Promise.withResolvers<LocalSpaceDirectoryPage>()
  api.listDirectory.mockReturnValueOnce(sync.promise)
  change('')
  await tick(500)
  expect(root.querySelector('.desktop-file-loading, .n-spin')).toBeNull()
  expect(tree.getAttribute('aria-busy')).toBe('false')
  sync.resolve(directory)
  await tick()
  const row = root.querySelector<HTMLElement>('[data-path="src"]')!
  const opening = Promise.withResolvers<LocalSpaceDirectoryPage>()
  api.listDirectory.mockReturnValueOnce(opening.promise)
  row.click()
  await tick(250)
  expect(row.getAttribute('aria-busy')).toBe('true')
  opening.resolve(empty)
  await tick()
  const background = Promise.withResolvers<LocalSpaceDirectoryPage>()
  api.listDirectory.mockReturnValueOnce(background.promise)
  change('src')
  await tick(500)
  expect(row.getAttribute('aria-busy')).toBeNull()
  expect(row.querySelector('.is-loading, .explorer-loading')).toBeNull()
  expect(root.querySelector('[data-path="src"]')).toBe(row)
  expect(root.querySelector('[role="tree"]')).toBe(tree)
  expect(api.fileHistory).toHaveBeenCalledTimes(1)
  background.resolve(empty)
  await tick()
  const manual = Promise.withResolvers<LocalSpaceDirectoryPage>()
  api.listDirectory.mockReturnValueOnce(manual.promise)
  root.querySelector<HTMLButtonElement>('.explorer-toolbar [aria-label="刷新"]')!.click()
  await tick(250)
  expect(tree.getAttribute('aria-busy')).toBe('true')
  expect(root.querySelector('.n-spin')).not.toBeNull()
  manual.resolve(directory)
  await tick()
})

it('keeps a missing explicit reveal retryable and expands its ancestors once they are available', async () => {
  const { root, first, tab, api } = mount()
  tab.value = { ...tab.value, treeTarget: { kind: 'file', path: 'src/note.txt' } }
  first.resolve(empty)
  await tick()
  const retry = root.querySelector<HTMLButtonElement>('.context-tree-retry')!
  expect(retry).not.toBeNull()
  api.listDirectory.mockResolvedValueOnce(directory).mockResolvedValueOnce({ ...empty, entries: [{ name: 'note.txt', path: 'src/note.txt', kind: 'file', unavailable: false }] })
  retry.click()
  await tick()
  expect(root.querySelector('.context-tree-error')).toBeNull()
  expect(root.querySelector('[data-path="src"]')?.getAttribute('aria-expanded')).toBe('true')
  expect(root.querySelector('[data-path="src/note.txt"]')?.getAttribute('aria-selected')).toBe('true')
})

it.each([
  { launcher: true, restoredOwner: 'other', restored: false },
  { launcher: false, restoredOwner: 'files', restored: false },
  { launcher: true, restoredOwner: 'files', restored: true },
])('only restores an existing sidebar of this tab with a live launcher: %o', async (options) => {
  const { root, first, execute, api } = mount({ ...options, sidebar: 'git.fixture' })
  first.resolve(empty)
  await tick()
  expect(execute).not.toHaveBeenCalled()
  expect(!!root.querySelector('[data-sidebar-view="plugin"]')).toBe(options.restored)
  expect(!!root.querySelector('[role="tree"]')).toBe(!options.restored)
  expect(api.listDirectory).toHaveBeenCalledTimes(options.restored ? 0 : 1)
})
