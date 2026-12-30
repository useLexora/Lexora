import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { WorkspaceRuntimeCacheResult } from '@buddy-shared/releases/workspaceRuntime'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { RuntimeAccessRequest, RuntimeAccessResult } from '@buddy-shared/spaces/workspaceRuntimeAccess'
import type { TerminalPresentation, TerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { extensionManifestSchema } from '@buddy-shared/extensions/extensionManifest'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { registerResourceContributions } from '@/app/workbench/registerResourceContributions'
import { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import { useWorkbenchLaunchers } from '@/workbench/browser/useWorkbenchLaunchers'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { useTaskResourcePanel } from '../useTaskResourcePanel'
import { remoteProgramTarget } from '../useWorkspaceRuntimeGate'
import { contextPanelFixture } from './contextPanelFixture'

type PanelOptions = Parameters<typeof useTaskResourcePanel>[0]

function fixture(overrides: Partial<PanelOptions> = {}) {
  const f = contextPanelFixture({ activeConversationId: shallowRef('task-a'), activeRunId: shallowRef('latest-run-a') })
  let presentation: ((event: TerminalPresentation) => void) | undefined
  f.options.terminal.api.onPresentation = (listener) => {
    presentation = listener
    return () => {
      presentation = undefined
    }
  }
  const input: Omit<PanelOptions, 'guestCatalog'> = {
    ...f.options,
    autoCollapse: shallowRef(true),
    linkOpening: shallowRef('in-app'),
    files: { resolve: async () => { throw new Error('Unexpected file resolution') } },
    openFile: async () => { throw new Error('Unexpected file opening') },
    browser: {
      navigate: async () => state('session', 'task-a'),
      onStateChanged: () => () => {},
      onGuestsChanged: () => () => {},
      listGuests: async () => [],
      listDetachedSessions: async () => [],
      revealAgentPage: async () => { throw new Error('Unexpected browser handoff') },
      onChildTabOpened: () => () => {},
      onDetachedPageClosed: () => () => {},
      chooseHtml: async () => null,
      setManualTabTask: async () => {},
      ensureSession: async conversationId => state('session', conversationId),
      close: async () => {},
      openFile: async () => { throw new Error('Unexpected file link') },
      openArtifact: async () => state('session', 'task-a'),
    },
    ...overrides,
  }
  const guestCatalog = new BrowserGuestCatalog(input.browser)
  onTestFinished(() => guestCatalog.dispose())
  const options: PanelOptions = { ...input, guestCatalog }
  const panel = f.scope.run(() => useTaskResourcePanel(options))!
  return { ...f, options, panel, present: (event: TerminalPresentation) => presentation?.(event) }
}

function state(sessionId: string, conversationId: string | null = null) {
  return { sessionId, conversationId, profileMode: 'default', url: 'about:blank', status: 'idle' } as DesktopBrowserState
}

function manualBrowser(panel: ReturnType<typeof useTaskResourcePanel>) {
  panel.addBrowser()
  const tab = panel.activeTab.value!
  if (tab.kind !== 'browser')
    throw new Error('Expected a browser tab')
  return tab
}

function artifact(artifactId = 'report'): LocalArtifact {
  return {
    artifactId,
    conversationId: 'task-a',
    runId: 'source-run-a',
    kind: 'file',
    name: 'report.txt',
    path: '/fixture/report.txt',
    mimeType: 'text/plain',
    previewUrl: null,
    sizeBytes: 1,
    sourceArtifactId: null,
    sourceToolCallId: 'tool',
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z',
  }
}

describe('workspace runtime feature ownership', () => {
  function setup(kind: 'local' | 'wsl' | 'ssh' = 'wsl') {
    const user = { uid: 1000, user: 'demo', home: '/home/demo' }
    const space = {
      ...multiDirSpace(),
      wsl: kind === 'wsl' ? { ...user, distributionId: crypto.randomUUID(), distributionName: 'Linux' } : undefined,
      ssh: kind === 'ssh' ? { ...user, alias: 'remote', identity: 'a'.repeat(64) } : undefined,
    }
    const target = 'linux-x64'
    const access = vi.fn<(input: RuntimeAccessRequest) => Promise<RuntimeAccessResult>>(async input => input.feature
      ? { status: 'update', target, feature: input.feature }
      : { status: 'ready', optionalUpdate: input.install ? undefined : { version: '1.2.1', recommended: '1.2.3', target } })
    const manage = vi.fn<() => Promise<WorkspaceRuntimeCacheResult>>()
    vi.stubGlobal('window', { lexoraDesktop: { app: { workspaceRuntime: { access, manage } } } })
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const spaces = shallowRef<LocalSpace[]>([space])
    const f = fixture({ spaces, scopeSpaceIds: shallowRef(new Map([['task:task-a', space.id]])) })
    f.panel.openFiles(space.id)
    const tab = f.panel.activeTab.value
    if (tab?.kind !== 'files')
      throw new Error('Expected a file tab')
    const gate = f.panel.runtimeGate
    const base = gate.gateFor(tab)!
    const mode = shallowRef<'optional' | 'search' | 'programs'>()
    const feature = f.scope.run(() => gate.useFeatureGate(() => tab.target, () => mode.value))!
    async function select(next?: typeof mode.value) {
      mode.value = next
      await nextTick()
      return feature.value
    }
    return { f, gate, base, tab, mode, feature, access, manage, select, spaces, space }
  }

  it.each(['wsl', 'ssh'] as const)('reuses ready programs across files and checks search independently (%s)', async (kind) => {
    const { select, access, gate, tab } = setup(kind)
    access.mockResolvedValue({ status: 'ready' })
    await select('programs')
    expect(await select()).toBeUndefined()
    expect((await select('programs'))?.stage).toBe('ready')
    await select('search')
    expect((await select('programs'))?.stage).toBe('ready')
    expect((await select('search'))?.stage).toBe('ready')
    expect(access.mock.calls.map(([request]) => request.feature)).toEqual([undefined, 'programs', 'search'])
    expect(gate.canLoadFiles(tab)).toBe(true)
  })

  it('keeps the current update prompt when a launcher refresh leaves the same sidebar active', async () => {
    const { f, gate, tab, access } = setup('ssh')
    const launcher = shallowRef({ enabled: true })
    const sidebar = f.scope.run(() => gate.useFeatureGate(() => tab.target, () => launcher.value.enabled ? 'programs' : undefined))!
    await nextTick()
    await nextTick()
    const prompt = sidebar.value
    expect(prompt).toMatchObject({ stage: 'blocked', action: 'update' })
    launcher.value = { enabled: true }
    await nextTick()
    expect(sidebar.value).toBe(prompt)
    expect(access.mock.calls.map(([request]) => request.feature)).toEqual([undefined, 'programs'])
  })

  it('shares an in-flight inspection across sidebar and standalone views until the last owning tab closes', async () => {
    const { f, select, access, gate, tab } = setup('ssh')
    const pending = deferred<RuntimeAccessResult>()
    access.mockReturnValueOnce(pending.promise).mockResolvedValue({ status: 'ready' })
    const abandoned = await select('programs')
    await select()
    const visible = shallowRef<string>()
    const view = f.scope.run(() => gate.useFeatureGate(() => visible.value ? tab.target : undefined, () => 'programs', () => visible.value))!
    f.panel.openView('repository', 'Repository')
    visible.value = 'repository'
    const sidebar = await select('programs')
    expect(view.value?.stage).toBe('check')
    expect(sidebar?.stage).toBe('check')
    expect(access).toHaveBeenCalledTimes(2)
    pending.resolve({ status: 'ready' })
    await pending.promise
    await nextTick()
    expect(abandoned?.stage).toBe('check')
    expect(view.value?.stage).toBe('ready')
    expect(sidebar?.stage).toBe('ready')
    await select()
    await f.panel.closeTab(tab.id)
    visible.value = undefined
    await nextTick()
    visible.value = 'repository'
    await nextTick()
    expect(view.value?.stage).toBe('ready')
    expect(access).toHaveBeenCalledTimes(2)
    visible.value = undefined
    await f.panel.closeTab('repository')
    await nextTick()
    f.panel.openView('next', 'Next')
    visible.value = 'next'
    await nextTick()
    expect(access).toHaveBeenCalledTimes(3)
  })

  it('does not retain failed checks or update prompts and retries without blocking files', async () => {
    const { access, select, gate, tab } = setup()
    access.mockResolvedValueOnce({ status: 'failed', reason: 'connection' })
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce({ status: 'update', feature: 'programs', target: 'linux-x64' })
      .mockResolvedValueOnce({ status: 'ready' })
    expect(await select('programs')).toMatchObject({ stage: 'blocked', error: 'connection' })
    await select()
    const failed = (await select('programs'))!
    expect(failed.error).toBe('connection')
    await gate.run(failed)
    expect(failed).toMatchObject({ stage: 'blocked', action: 'update' })
    await select()
    expect((await select('programs'))?.stage).toBe('ready')
    expect(access).toHaveBeenCalledTimes(5)
    expect(gate.canLoadFiles(tab)).toBe(true)
  })

  it('invalidates other capabilities after a connection failure and after installing a runtime update', async () => {
    const { access, select, manage, gate, base } = setup()
    access.mockResolvedValueOnce({ status: 'ready' }).mockResolvedValueOnce({ status: 'failed', reason: 'connection' }).mockResolvedValue({ status: 'ready' })
    await select('programs')
    expect((await select('search'))?.error).toBe('connection')
    await select('programs')
    const update = (await select('optional'))!
    manage.mockResolvedValueOnce({ status: 'done' })
    await gate.run(update)
    expect(base.stage).toBe('ready')
    expect(base.optionalUpdate).toBeUndefined()
    await select('programs')
    expect(access.mock.calls.map(([request]) => request.feature)).toEqual([undefined, 'programs', 'search', 'programs', undefined, 'programs'])
  })

  it('does not turn a blocked base prompt into implicit installation on re-entry', async () => {
    const { access, gate, tab, manage } = setup()
    gate.setRuntimeReady(false)
    gate.setRuntimeReady(true)
    access.mockResolvedValueOnce({ status: 'install', target: 'linux-x64', cached: true }).mockResolvedValueOnce({ status: 'ready' })
    const blocked = gate.gateFor(tab)
    await nextTick()
    expect(blocked).toMatchObject({ stage: 'blocked', action: 'install' })
    gate.gateFor(tab)
    await nextTick()
    expect(gate.canLoadFiles(tab)).toBe(true)
    expect(manage).not.toHaveBeenCalled()
    expect(access.mock.calls.every(([input]) => !input.install)).toBe(true)
  })

  it('drops old capabilities if an authorized installation finishes after leaving the prompt', async () => {
    const { access, gate, select, manage } = setup()
    const started = deferred<void>()
    const install = deferred<RuntimeAccessResult>()
    access.mockResolvedValueOnce({ status: 'ready' }).mockImplementationOnce(() => {
      started.resolve()
      return install.promise
    }).mockResolvedValue({ status: 'ready' })
    manage.mockResolvedValueOnce({ status: 'done' })
    await select('programs')
    const updating = gate.run((await select('optional'))!)
    await started.promise
    await select()
    install.resolve({ status: 'ready' })
    await updating
    expect((await select('programs'))?.stage).toBe('ready')
    expect(access.mock.calls.map(([input]) => input.feature ?? input.install)).toEqual([undefined, 'programs', 'linux-x64', 'programs'])
  })

  it('discards a late check across Core restart, target replacement and grant revocation', async () => {
    const { f, access, select, gate, feature, spaces, space, tab } = setup('ssh')
    const base = f.scope.run(() => gate.useBaseGate(() => f.panel.activeTab.value))!
    const pending = deferred<RuntimeAccessResult>()
    access.mockReturnValueOnce(pending.promise).mockResolvedValue({ status: 'ready' })
    await select('programs')
    gate.setRuntimeReady(false)
    await nextTick()
    expect(feature.value).toMatchObject({ stage: 'blocked', error: 'connection' })
    expect(gate.canLoadFiles(tab)).toBe(false)
    gate.setRuntimeReady(true)
    await nextTick()
    await nextTick()
    pending.resolve({ status: 'failed', reason: 'connection' })
    await select()
    expect(base.value?.stage).toBe('ready')
    expect((await select('programs'))?.stage).toBe('ready')
    expect(access).toHaveBeenCalledTimes(4)
    spaces.value = [{ ...space, ssh: { ...space.ssh!, identity: 'b'.repeat(64) } }]
    await nextTick()
    await nextTick()
    expect(access).toHaveBeenCalledTimes(6)
    spaces.value = [{ ...space, primaryDirectory: { ...space.primaryDirectory!, revokedAt: space.updatedAt } }]
    await nextTick()
    expect(feature.value).toMatchObject({ stage: 'blocked', error: 'directory' })
    expect(gate.canLoadFiles(tab)).toBe(false)
    expect(access).toHaveBeenCalledTimes(6)
  })

  it('does not share ready across directories or a replacement directory revision', async () => {
    const { f, gate, tab, access, space, spaces } = setup()
    access.mockResolvedValue({ status: 'ready' })
    const feature = f.scope.run(() => gate.useFeatureGate(() => {
      const active = f.panel.activeTab.value
      return active?.kind === 'files' ? active.target : undefined
    }, () => 'search'))!
    await nextTick()
    f.panel.openFiles(space.id, 'dir-2')
    await nextTick()
    f.panel.selectTab(tab.id)
    await nextTick()
    expect(feature.value?.stage).toBe('ready')
    spaces.value = [{ ...space, primaryDirectory: { ...space.primaryDirectory!, revision: 2 } }]
    await nextTick()
    f.panel.openFiles(space.id, 'dir-1')
    await nextTick()
    expect(access.mock.calls.filter(([item]) => item.feature).map(([item]) => [item.directoryId, item.revision])).toEqual([['dir-1', 1], ['dir-2', 1], ['dir-1', 2]])
  })

  it('ignores an in-flight inspection superseded by installation and never completes after disposal', async () => {
    const { f, gate, tab, access, select, manage } = setup()
    const pending = deferred<RuntimeAccessResult>()
    const recheck = deferred<RuntimeAccessResult>()
    access.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ status: 'ready' }).mockReturnValueOnce(recheck.promise)
    const other = f.scope.run(() => gate.useFeatureGate(() => tab.target, () => 'programs'))!
    await nextTick()
    manage.mockResolvedValueOnce({ status: 'done' })
    await gate.run((await select('optional'))!)
    pending.resolve({ status: 'update', target: 'linux-x64', feature: 'programs' })
    await nextTick()
    await nextTick()
    expect(other.value?.stage).toBe('check')
    expect(access.mock.calls.map(([request]) => request.feature)).toEqual([undefined, 'programs', undefined, 'programs'])
    f.scope.stop()
    recheck.resolve({ status: 'ready' })
    await nextTick()
    await nextTick()
    expect(other.value?.stage).toBe('check')
    expect(gate.canLoadFiles(tab)).toBe(false)
  })

  it('keeps ready content during on-demand revalidation but surfaces a missing capability', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { access, select, feature } = setup()
    const refresh = deferred<RuntimeAccessResult>()
    access.mockResolvedValueOnce({ status: 'ready' }).mockReturnValueOnce(refresh.promise)
    await select('programs')
    await select()
    vi.advanceTimersByTime(31_000)
    expect(access).toHaveBeenCalledTimes(2)
    expect((await select('programs'))?.stage).toBe('ready')
    expect(access).toHaveBeenCalledTimes(3)
    refresh.resolve({ status: 'update', feature: 'programs', target: 'linux-x64' })
    await refresh.promise
    await nextTick()
    expect(feature.value).toMatchObject({ stage: 'blocked', action: 'update', requiredFeature: 'programs' })
  })

  it('checks the live grant and matching directory launcher for sidebar and resource views, not persisted permissions', async () => {
    const { f, tab, gate } = setup()
    const extensionId = 'tests.programs'
    const viewType = `${extensionId}.panel`
    const sidebarId = `${extensionId}.sidebar`
    const resourceId = `${extensionId}.resource`
    const manifest = extensionManifestSchema.parse({
      schemaVersion: 1,
      apiVersion: 5,
      id: extensionId,
      name: 'Programs',
      version: '1.0.0',
      engines: { lexora: '*' },
      permissions: { programs: ['rg'], remotePrograms: ['rg'] },
      contributes: {
        views: [{ id: viewType, title: 'Panel', entry: 'panel.js', resource: 'none' }],
        launchers: [
          { id: sidebarId, title: 'Files', view: viewType, target: 'files.sidebar' },
          { id: resourceId, title: 'Panel', view: viewType, target: 'resource.menu' },
        ],
      },
    })
    const plugin: ExtensionStatus = { manifest, revision: 'one', enabled: true, compatible: true, development: false, pending: null, state: 'inactive', generation: null, error: null, activationMs: null, logs: [] }
    const data = { extensionId, viewType, directory: { ...tab.target }, launcherId: resourceId, remotePrograms: ['rg'] }
    const view: WorkbenchView = { id: 'panel', title: 'Panel', type: viewType, location: 'context', state: {}, resource: { id: 'one', scheme: 'extension', data } }
    const sidebar = { ...view, state: { contextTabId: tab.id, sidebar: sidebarId }, resource: { ...view.resource, data: { ...data, launcherId: sidebarId } } }
    expect(remoteProgramTarget([plugin], sidebar, tab)).toEqual(tab.target)
    expect(remoteProgramTarget([plugin], sidebar)).toBeUndefined()
    expect(remoteProgramTarget([plugin], view, tab)).toBeUndefined()
    expect(remoteProgramTarget([plugin], sidebar, { ...tab, target: { ...tab.target, revision: 2 } })).toBeUndefined()
    expect(remoteProgramTarget([{ ...plugin, state: 'blocked' }], view)).toBeUndefined()
    expect(remoteProgramTarget([plugin], { ...view, type: 'tests.programs.other' })).toBeUndefined()
    const installed = shallowRef<ExtensionStatus[]>([{ ...plugin, manifest: { ...manifest, permissions: { ...manifest.permissions, remotePrograms: undefined } } }])
    const prompt = f.scope.run(() => gate.useFeatureGate(() => remoteProgramTarget(installed.value, view), () => 'programs'))!
    expect(prompt.value).toBeUndefined()
    installed.value = [plugin]
    await nextTick()
    await nextTick()
    expect(prompt.value).toMatchObject({ stage: 'blocked', requiredFeature: 'programs', action: 'update' })
    installed.value = [{ ...plugin, enabled: false }]
    await nextTick()
    expect(prompt.value).toBeUndefined()
  })

  it.each(['local', 'wsl', 'ssh'] as const)('checks programs only on Linux workspaces and isolates the base gate (%s)', async (kind) => {
    const { gate, tab, mode, feature, access } = setup(kind)
    mode.value = 'programs'
    await nextTick()
    await nextTick()
    if (kind === 'local') {
      expect(feature.value).toBeUndefined()
      expect(access.mock.calls).toHaveLength(0)
    }
    else {
      expect(feature.value).toMatchObject({ stage: 'blocked', requiredFeature: 'programs', action: 'update' })
      expect(access.mock.calls.at(-1)?.[0]).toEqual({ spaceId: tab.target.spaceId, directoryId: tab.target.directoryId, revision: tab.target.revision, feature: 'programs' })
    }
    expect(gate.canLoadFiles(tab)).toBe(true)
  })

  it('isolates cancellation, failure and success of a voluntary target update from files and terminal startup', async () => {
    const { f, tab, gate, base, mode, feature, manage } = setup()
    await nextTick()
    expect(base.stage).toBe('ready')
    expect(base.optionalUpdate?.version).toBe('1.2.1')
    mode.value = 'optional'
    await nextTick()
    const update = feature.value!
    expect(update.stage).toBe('blocked')
    manage.mockResolvedValueOnce({ status: 'canceled' }).mockResolvedValueOnce({ status: 'failed', reason: 'download' }).mockResolvedValueOnce({ status: 'done' })
    await gate.run(update, true)
    expect(update.error).toBeUndefined()
    await gate.run(update)
    expect(update.error).toBe('download')
    expect(gate.canLoadFiles(tab)).toBe(true)
    await f.panel.addTerminal()
    expect(gate.gateFor(f.panel.activeTab.value!)).toBe(base)
    expect(base.stage).toBe('ready')
    await gate.run(update)
    expect(update.stage).toBe('ready')
    expect(base.optionalUpdate).toBeUndefined()
    expect(gate.canLoadFiles(tab)).toBe(true)
  })

  it('does not install for an abandoned search or replace a voluntary update prompt after a late download', async () => {
    const { gate, tab, mode, feature, manage, access } = setup()
    const download = deferred<WorkspaceRuntimeCacheResult>()
    manage.mockReturnValueOnce(download.promise)
    mode.value = 'search'
    await nextTick()
    await nextTick()
    expect(feature.value?.requiredFeature).toBe('search')
    const updating = gate.run(feature.value!)
    mode.value = 'optional'
    await nextTick()
    download.resolve({ status: 'done' })
    await updating
    expect(feature.value).toMatchObject({ stage: 'blocked', optionalUpdate: { version: '1.2.1' }, action: 'update' })
    expect(access.mock.calls.map(([input]) => input.install)).not.toContain('linux-x64')
    expect(gate.canLoadFiles(tab)).toBe(true)
  })
})

describe('terminal tab ownership', () => {
  it('restarts a restored terminal in its pinned window slot without stealing a newer selection', async () => {
    const f = fixture({ mode: shallowRef('independent') })
    const old = crypto.randomUUID()
    const id = `terminal:${old}`
    const session = { id: crypto.randomUUID(), cwd: '/work' }
    const next = `terminal:${session.id}`
    const pending = deferred<typeof session>()
    const released: string[] = []
    const targets: TerminalTarget[] = []
    f.options.terminal.api.create = (target) => {
      targets.push(target)
      return pending.promise
    }
    f.options.terminal.api.close = async (sessionId) => {
      released.push(sessionId)
    }
    f.panel.restoreSnapshot({
      tabs: [
        { kind: 'terminal', id, sessionId: old, scope: 'task:owner', pinned: true },
        { kind: 'view', id: 'other', viewId: 'other', label: 'Other', scope: 'task:owner', pinned: true },
      ],
      groups: [{ id: 'window', tabs: [id, 'other'], active: id }],
    })
    const opening = f.panel.restartTerminal(id)
    await f.panel.restartTerminal(id)
    expect(targets).toEqual([{ kind: 'conversation', id: 'owner' }])
    expect(f.panel.groupActiveTab('window')?.id).toBe(id)
    f.panel.selectTab('other')
    pending.resolve(session)
    await opening
    expect(f.panel.groupTabs('window').map(tab => tab.id)).toEqual([next, 'other'])
    expect(f.panel.groupActiveTab('window')?.id).toBe('other')
    expect(f.panel.snapshot().tabs[0]).toEqual({ kind: 'terminal', id: next, sessionId: session.id, scope: 'task:owner', pinned: true })
    expect(released).toEqual([old])
  })

  it('leaves live or failed terminals intact and releases a restart that loses its tab', async () => {
    const f = fixture()
    const old = crypto.randomUUID()
    const id = `terminal:${old}`
    const sessions = new Set<string>([old])
    const api = f.options.terminal.api
    f.panel.registerTerminal({ kind: 'terminal', id, sessionId: old, scope: 'task:task-a' }, true)
    const snapshot = { data: 'previous output', seq: 3, cols: 80, rows: 24, exitCode: null }
    api.snapshot = async () => snapshot
    api.close = async (sessionId) => {
      sessions.delete(sessionId)
    }
    api.create = async () => ({ error: 'limit' })
    await f.panel.restartTerminal(id)
    expect(f.options.terminal.onError).not.toHaveBeenCalled()
    api.snapshot = async () => ({ ...snapshot, exitCode: 1 })
    await f.panel.restartTerminal(id)
    expect(f.options.terminal.onError).toHaveBeenCalledWith('limit')
    api.create = async () => null
    await f.panel.restartTerminal(id)
    expect(f.panel.activeTab.value?.id).toBe(id)
    expect(sessions.has(old)).toBe(true)
    expect(f.panel.isTerminalStarting(id)).toBe(false)
    const pending = deferred<{ id: string, cwd: string }>()
    api.create = async () => {
      const session = await pending.promise
      sessions.add(session.id)
      return session
    }
    const opening = f.panel.restartTerminal(id)
    await nextTick()
    expect(await f.panel.closeTab(id)).toBe(true)
    pending.resolve({ id: crypto.randomUUID(), cwd: '/work' })
    await opening
    expect(f.panel.allTabs.value).toEqual([])
    expect(sessions.size).toBe(0)
  })

  it('keeps the original session during Linux preparation and after a rejected restart', async () => {
    const space = { ...multiDirSpace(), wsl: { distributionId: crypto.randomUUID(), distributionName: 'Linux', uid: 1000, user: 'demo', home: '/home/demo' } }
    const f = fixture({ spaces: shallowRef([space]), scopeSpaceIds: shallowRef(new Map([['task:task-a', space.id]])) })
    const old = crypto.randomUUID()
    const tab = { kind: 'terminal', id: `terminal:${old}`, sessionId: old, scope: 'task:task-a' } as const
    f.panel.registerTerminal(tab, true)
    f.options.terminal.api.create = async () => ({ error: 'wslShell' })
    await f.panel.restartTerminal(tab.id)
    const setup = f.panel.activeTab.value
    if (setup?.kind !== 'terminal' || !setup.runtimeTarget)
      throw new Error('Expected the restart to wait for the workspace runtime')
    expect(setup.sessionId).toBe(old)
    expect(f.panel.snapshot().tabs).toEqual([tab])
    await f.panel.resumeTerminal(setup)
    expect(f.options.terminal.onError).toHaveBeenCalledWith('wslShell')
    expect(f.panel.activeTab.value).toEqual(tab)
  })

  it('drops closed Linux setup tabs from persistence and releases late terminal sessions', async () => {
    const space = {
      ...multiDirSpace(),
      wsl: { distributionId: crypto.randomUUID(), distributionName: 'Linux', uid: 1000, user: 'demo', home: '/home/demo' },
    }
    const f = fixture({ spaces: shallowRef([space]), scopeSpaceIds: shallowRef(new Map([['task:task-a', space.id]])) })
    const pending = deferred<{ id: string, cwd: string }>()
    const sessions = new Set<string>()
    f.options.terminal.api.create = async () => {
      const session = await pending.promise
      sessions.add(session.id)
      return session
    }
    f.options.terminal.api.close = async (id) => {
      sessions.delete(id)
    }
    await f.panel.addTerminal()
    const tab = f.panel.activeTab.value
    if (tab?.kind !== 'terminal' || !tab.runtimeTarget)
      throw new Error('Expected a pending Linux terminal')
    expect(tab.runtimeTarget).toEqual({ spaceId: space.id, directoryId: 'dir-1', revision: 1 })
    expect(f.panel.snapshot().tabs).toEqual([])
    const opening = f.panel.resumeTerminal(tab)
    expect(await f.panel.closeTab(tab.id)).toBe(true)
    pending.resolve({ id: crypto.randomUUID(), cwd: '/workspace/one' })
    await opening
    expect(sessions.size).toBe(0)
    expect(f.panel.tabs.value).toEqual([])
  })

  it('reveals the same session without launching a shell, recording a user action or echoing a host close', async () => {
    const f = fixture()
    const event = { action: 'show', conversationId: 'task-a', id: crypto.randomUUID(), cwd: '/example' } as const
    const id = `terminal:${event.id}`
    const commands: string[] = []
    f.options.terminal.api.create = async () => {
      commands.push('create')
      return null
    }
    f.options.terminal.api.close = async () => {
      commands.push('close')
    }
    f.options.terminal.api.write = async () => {
      commands.push('write')
    }
    f.options.terminal.api.snapshot = async () => ({ seq: 0, cols: 80, rows: 24, data: '', exitCode: null })
    f.present(event)
    expect(f.panel.activeTab.value).toMatchObject({ id, sessionId: event.id, cwd: event.cwd, scope: 'task:task-a' })
    expect(f.panel.isOpen.value).toBe(true)
    expect(f.operations).toEqual([])
    f.panel.setTabPinned(id, true)
    const pinned = f.panel.activeTab.value
    f.panel.openView('document', 'Report')
    await f.panel.closePanel(null)
    f.present({ ...event, cwd: '/other' })
    expect(f.panel.activeTab.value).toBe(pinned)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([id, 'document'])
    expect(f.panel.isOpen.value).toBe(true)
    f.present({ ...event, conversationId: 'task-b' })
    f.present({ ...event, conversationId: 'task-b', action: 'close' })
    expect(f.panel.activeTab.value).toBe(pinned)
    f.present({ ...event, action: 'close' })
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['document'])
    expect(f.panel.activeTab.value?.id).toBe('document')
    f.scope.stop()
    f.present(event)
    expect(f.panel.hasTab(id)).toBe(false)
    expect(commands).toEqual([])
  })

  it.each(['task', 'space', 'independent'] as const)('does not focus a different task in %s mode, even with an empty selection', async (mode) => {
    const activeConversationId = shallowRef('task-a')
    const taskVisible = shallowRef(true)
    const scopeSpaceIds = shallowRef(new Map([['task:task-a', 'space'], ['task:task-b', 'space']]))
    const panelMode = shallowRef<'task' | 'space' | 'independent'>(mode)
    const f = fixture({ activeConversationId, taskVisible, scopeSpaceIds, mode: panelMode })
    const event = { action: 'show', conversationId: 'task-b', id: crypto.randomUUID(), cwd: '/example' } as const
    f.present(event)
    expect(f.panel.allTabs.value).toMatchObject([{ kind: 'terminal', scope: 'task:task-b' }])
    expect(f.panel.activeTab.value).toBeNull()
    expect(f.panel.isOpen.value).toBe(false)
    panelMode.value = 'independent'
    expect(f.panel.activeTab.value).toBeNull()
    panelMode.value = mode
    f.panel.openView('document', 'Report')
    await f.panel.closePanel(null)
    f.present(event)
    expect(f.panel.activeTab.value?.id).toBe('document')
    taskVisible.value = false
    activeConversationId.value = 'task-b'
    if (mode === 'task')
      expect(f.panel.activeTab.value?.id).toBe(`terminal:${event.id}`)
    f.present(event)
    expect(f.panel.isOpen.value).toBe(false)
    taskVisible.value = true
    f.present(event)
    expect(f.panel.activeTab.value?.id).toBe(`terminal:${event.id}`)
    expect(f.panel.isOpen.value).toBe(true)
    await f.panel.closePanel(null)
    f.panel.discardConversation('task-b')
    f.present(event)
    expect(f.panel.hasTab(`terminal:${event.id}`)).toBe(false)
    expect(f.panel.isOpen.value).toBe(false)
  })

  it('keeps a deferred open with its original task, and restores only an opaque session reference', async () => {
    const id = crypto.randomUUID()
    const gate = deferred<{ id: string, cwd: string }>()
    const task = shallowRef<string | null>('a')
    const f = fixture({ activeConversationId: task })
    const targets: TerminalTarget[] = []
    f.options.terminal.api.create = async (target) => {
      targets.push(target)
      return gate.promise
    }
    const opening = f.panel.addTerminal()
    task.value = 'b'
    gate.resolve({ id, cwd: '/example/private' })
    await opening
    expect(targets).toEqual([{ kind: 'conversation', id: 'a' }])
    expect(f.panel.tabs.value).toEqual([])
    task.value = 'a'
    expect(f.panel.activeTab.value).toMatchObject({ scope: 'task:a', kind: 'terminal', cwd: '/example/private' })
    const saved = JSON.parse(JSON.stringify(f.panel.snapshot()))
    expect(saved.tabs).toEqual([{ kind: 'terminal', scope: 'task:a', id: `terminal:${id}`, sessionId: id }])
    const restored = fixture({ activeConversationId: task })
    restored.options.terminal.api.create = () => {
      throw new Error('restore must not launch a shell')
    }
    restored.panel.restoreSnapshot(saved)
    expect(restored.panel.activeTab.value).toEqual(saved.tabs[0])
    expect(await restored.panel.closeTab(`terminal:${id}`)).toBe(true)
    expect(restored.panel.tabs.value).toEqual([])
  })

  it('protects running shells; switching to independent mode does not reparent a draft terminal', async () => {
    const mode = shallowRef<'task' | 'independent'>('task')
    const f = fixture({ activeConversationId: shallowRef(null), activeDraftId: shallowRef('d'), mode, scopeSpaceIds: shallowRef(new Map([['draft:d', 'space']])) })
    const targets: TerminalTarget[] = []
    const sessions = new Set<string>()
    f.options.terminal.api.create = async (target) => {
      targets.push(target)
      const id = crypto.randomUUID()
      sessions.add(id)
      return { id, cwd: '/example/dir' }
    }
    f.options.terminal.api.snapshot = async id => sessions.has(id) ? { seq: 0, cols: 80, rows: 24, data: '', exitCode: null } : null
    f.options.terminal.api.close = async (id) => {
      sessions.delete(id)
    }
    await f.panel.addTerminal()
    const first = f.panel.activeTab.value!
    expect(await f.panel.closeTab(first.id)).toBe(false)
    expect(f.panel.hasTab(first.id)).toBe(true)
    mode.value = 'independent'
    await f.panel.addTerminal()
    expect(targets).toEqual([{ kind: 'draft', id: 'd', spaceId: 'space' }, { kind: 'directory' }])
    expect(await f.panel.confirmTerminalDiscard('draft:d')).toBe(false)
    f.options.terminal.confirmClose = async count => count === 1
    expect(await f.panel.confirmTerminalDiscard('draft:d')).toBe(true)
    const independent = f.panel.activeTab.value!
    const release = f.panel.discardDraft('d')
    expect(f.panel.allTabs.value).toEqual([independent])
    await release()
    expect(sessions.size).toBe(1)
    expect(await f.panel.closeTab(independent.id)).toBe(true)
    expect(sessions.size).toBe(0)
  })

  it('releases a session created after its owner was discarded without resurrecting a tab', async () => {
    const f = fixture()
    const id = crypto.randomUUID()
    const gate = deferred<{ id: string, cwd: string }>()
    const sessions = new Set<string>([id])
    f.options.terminal.api.create = () => gate.promise
    f.options.terminal.api.close = async (id) => {
      sessions.delete(id)
    }
    const opening = f.panel.addTerminal()
    f.panel.discardConversation('task-a')
    gate.resolve({ id, cwd: '/example' })
    await opening
    expect(f.panel.allTabs.value).toEqual([])
    expect(sessions.size).toBe(0)
  })
})

describe('resource panel close', () => {
  it('keeps pins when reopening resources and restoring snapshots, and isolates bulk close to visible tabs', async () => {
    const activeConversationId = shallowRef<string | null>('task-a')
    const f = fixture({ activeConversationId })
    f.panel.openView('first', 'First')
    f.panel.openView('pinned', 'Pinned')
    f.panel.setTabPinned('pinned', true)
    f.panel.openView('pinned', 'Updated')
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['pinned', 'first'])
    activeConversationId.value = 'task-b'
    f.panel.openView('hidden', 'Hidden')
    activeConversationId.value = 'task-a'
    const restored = fixture()
    restored.panel.restoreSnapshot(JSON.parse(JSON.stringify(f.panel.snapshot())))
    expect(restored.panel.tabs.value.map(tab => [tab.id, !!tab.pinned])).toEqual([['pinned', true], ['first', false]])
    await restored.panel.closeTabs(['pinned', 'first', 'hidden'])
    expect(restored.panel.allTabs.value.map(tab => tab.id)).toEqual(['pinned', 'hidden'])
    expect(await restored.panel.closeTab('pinned')).toBe(true)
    expect(restored.panel.allTabs.value.map(tab => tab.id)).toEqual(['hidden'])
  })

  it('keeps the whole native group until terminal and workbench consent, then releases only its resources including pins', async () => {
    const f = fixture()
    const { panel } = f
    const windows = new Set<string>()
    let close!: (id: string) => Promise<boolean>
    panel.connectGroupWindows({
      open: async (id) => { windows.add(id) },
      has: id => windows.has(id),
      close: (id) => { windows.delete(id) },
      focus: () => {},
      onCloseRequest: (listener) => {
        close = listener
        return () => {}
      },
      onClosing: () => () => {},
      canPresent: () => true,
      canMove: () => true,
    })
    const browser = manualBrowser(panel)
    panel.retainBrowserSession(state('guest'), browser.browserKey)
    panel.setTabPinned(browser.id, true)
    panel.openView('first', 'First', undefined, true)
    panel.openView('second', 'Second', undefined, true)
    const pty = { kind: 'terminal', id: 'terminal:pty', sessionId: 'pty', cwd: '/fixture', scope: 'task:task-a' } as const
    panel.registerTerminal(pty, true)
    await panel.transferGroup('main', 'new')
    const group = panel.groupOf(pty.id)
    const released: string[] = []
    f.options.browser.close = async (id) => {
      released.push(id)
    }
    f.options.terminal.api.close = async (id) => {
      released.push(id)
    }
    f.options.terminal.api.snapshot = async () => ({ seq: 0, cols: 80, rows: 24, data: 'interactive', exitCode: null })
    let confirm = false
    f.options.terminal.confirmClose = async (count, windowId) => count === 1 && windowId === group && confirm
    f.panel.openView('keep', 'Keep')
    const outside = manualBrowser(panel)
    panel.retainBrowserSession(state('outside'), outside.browserKey)
    await panel.transferTab(outside.id, 'new')
    const before = panel.snapshot()
    let workbench: 'cancel' | 'close' = 'cancel'
    const deciding = deferred<void>()
    f.options.closeContextViews = async (ids, signal, windowId) => {
      expect(ids).toEqual(['first', 'second'])
      expect(windowId).toBe(group)
      await deciding.promise
      if (workbench === 'cancel' || signal?.aborted)
        return false
      ids.forEach(panel.removeView)
      return true
    }
    expect(await close(group)).toBe(false)
    confirm = true
    const veto = close(group)
    const duplicate = panel.closeTab(pty.id)
    expect(await panel.transferTab(pty.id, 'main')).toBe(false)
    expect(await panel.transferTab('keep', group)).toBe(false)
    deciding.resolve()
    expect(await Promise.all([veto, duplicate])).toEqual([false, false])
    expect(panel.snapshot()).toEqual(before)
    expect(windows.has(group)).toBe(true)
    expect(released).toEqual([])
    workbench = 'close'
    const preparing = deferred<void>()
    const resume = deferred<void>()
    const closeViews = f.options.closeContextViews
    f.options.closeContextViews = async (...args) => {
      preparing.resolve()
      await resume.promise
      return closeViews(...args)
    }
    const stale = close(group)
    await preparing.promise
    panel.updateView('first', 'New revision', true)
    resume.resolve()
    expect(await stale).toBe(false)
    expect(panel.groupTabs(group).map(tab => tab.id)).toEqual([browser.id, 'first', 'second', pty.id])
    expect(released).toEqual([])
    expect(await close(group)).toBe(true)
    expect(windows.has(group)).toBe(true) // The native request owns shell destruction.
    expect(released.sort()).toEqual(['guest', 'pty'])
    expect(panel.groupTabs('main').map(tab => tab.id)).toEqual(['keep'])
    expect(panel.groupTabs(panel.groupOf(outside.id)).map(tab => tab.id)).toEqual([outside.id])
    expect(panel.snapshot().tabs.map(tab => tab.id)).toEqual(['keep', outside.id])
  })

  it('stops a batch at a cancelled save and preserves the remaining views', async () => {
    const f = fixture({ closeContextViews: async ids => !ids.includes('dirty') })
    for (const id of ['clean', 'dirty', 'after'])
      f.panel.openView(id, id)
    await f.panel.closeTabs(['clean', 'dirty', 'after'])
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['dirty', 'after'])
  })

  it('preserves tabs opened or pinned while a batch waits for a close', async () => {
    const gate = deferred<boolean>()
    const f = fixture({ closeContextViews: () => gate.promise })
    for (const id of ['first', 'second'])
      f.panel.openView(id, id)
    const closing = f.panel.closeTabs(['first', 'second'])
    f.panel.setTabPinned('second', true)
    f.panel.openView('new', 'New')
    gate.resolve(true)
    await closing
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['second', 'new'])
  })

  it('stops the remaining batch after switching away and back to the scope', async () => {
    const gate = deferred<boolean>()
    const activeConversationId = shallowRef<string | null>('task-a')
    const f = fixture({ activeConversationId, closeContextViews: () => gate.promise })
    for (const id of ['first', 'second'])
      f.panel.openView(id, id)
    const closing = f.panel.closeTabs(['first', 'second'])
    activeConversationId.value = 'task-b'
    activeConversationId.value = 'task-a'
    gate.resolve(true)
    await closing
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['second'])
  })

  it.each(['space', 'independent'] as const)('records a user close with the original source only after the last visible tab closes in %s mode', async (mode) => {
    const f = fixture({
      mode: shallowRef(mode),
      activeConversationId: shallowRef(mode === 'space' ? 'task-b' : 'task-a'),
      activeRunId: shallowRef('latest-run-b'),
      scopeSpaceIds: shallowRef(new Map([['task:task-a', 'space'], ['task:task-b', 'space']])),
    })
    await f.panel.openArtifact(artifact('first'))
    await f.panel.openArtifact(artifact('last'))
    await f.panel.closeTab('artifact:first')
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['artifact:last'])
    expect(f.host.getState().open).toBe(true)
    expect(await f.panel.closeTab('artifact:last')).toBe(true)
    expect(f.host.getState().open).toBe(false)
    expect(f.operations.map(({ action, actor, source }) => ({ action, actor, source }))).toEqual([
      { action: 'open', actor: 'user', source: { conversationId: 'task-a', runId: 'source-run-a' } },
      { action: 'close', actor: 'user', source: { conversationId: 'task-a', runId: 'source-run-a' } },
    ])
  })

  it('does not collapse after closing a resource outside the visible scope', async () => {
    const activeConversationId = shallowRef<string | null>('task-a')
    const f = fixture({ activeConversationId })
    await f.panel.openArtifact(artifact())
    activeConversationId.value = 'task-b'
    expect(f.panel.tabs.value).toEqual([])
    await f.panel.closeTab('artifact:report')
    expect(f.host.getState().open).toBe(true)
  })

  it('preserves a cancelled close and allows the view owner to remove its tab on retry', async () => {
    const f = fixture({ closeContextViews: async () => false })
    f.panel.openView('view', 'View', { conversationId: 'task-a', runId: 'source-run-a' })
    expect(await f.panel.closeTab('view')).toBe(false)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['view'])
    expect(f.host.getState().open).toBe(true)
    f.options.closeContextViews = async (ids) => {
      for (const id of ids) f.panel.removeView(id)
      return true
    }
    expect(await f.panel.closeTab('view')).toBe(true)
    expect(f.host.getState().open).toBe(false)
    expect(f.operations.at(-1)).toMatchObject({ action: 'close', actor: 'user', source: { runId: 'source-run-a' } })
  })

  it('preserves a manual reopen while a view close is pending', async () => {
    const gate = deferred<boolean>()
    const f = fixture({ closeContextViews: () => gate.promise })
    f.panel.openView('view', 'View')
    const closing = f.panel.closeTab('view')
    f.panel.toggle()
    f.panel.toggle()
    gate.resolve(true)
    expect(await closing).toBe(true)
    expect(f.panel.tabs.value).toEqual([])
    expect(f.host.getState().open).toBe(true)
  })

  it('checks the current switch value after asynchronous close preparation', async () => {
    const gate = deferred<boolean>()
    const autoCollapse = shallowRef(true)
    const f = fixture({ autoCollapse, closeContextViews: () => gate.promise })
    f.panel.openView('view', 'View')
    const closing = f.panel.closeTab('view')
    autoCollapse.value = false
    gate.resolve(true)
    await closing
    expect(f.host.getState().open).toBe(true)
  })

  it('does not collapse after leaving and returning to the same empty scope', async () => {
    const gate = deferred<boolean>()
    const activeConversationId = shallowRef<string | null>('task-a')
    const f = fixture({ activeConversationId, closeContextViews: () => gate.promise })
    f.panel.openView('view', 'View')
    const closing = f.panel.closeTab('view')
    activeConversationId.value = 'task-b'
    activeConversationId.value = 'task-a'
    gate.resolve(true)
    await closing
    expect(f.host.getState().open).toBe(true)
  })

  it('waits for a manual browser to initialize and release before removing its tab', async () => {
    const creation = deferred<DesktopBrowserState>()
    const release = deferred<void>()
    const sessions = new Set<string>()
    const f = fixture()
    f.options.browser.ensureSession = () => creation.promise
    f.options.browser.close = async (id) => {
      await release.promise
      if (!sessions.delete(id))
        throw new Error('Session already released')
    }
    const tab = manualBrowser(f.panel)
    const starting = f.panel.ensureBrowserSession(null, tab.browserKey)
    const closing = f.panel.closeTab(tab.id)
    const duplicate = f.panel.closeTab(tab.id)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([tab.id])
    expect(f.host.getState().open).toBe(true)
    sessions.add('manual-session')
    creation.resolve(state('manual-session'))
    await starting
    await nextTick()
    expect(sessions.size).toBe(1)
    expect(f.host.getState().open).toBe(true)
    release.resolve()
    expect(await Promise.all([closing, duplicate])).toEqual([true, true])
    expect(sessions.size).toBe(0)
    expect(f.panel.tabs.value).toEqual([])
    expect(f.host.getState().open).toBe(false)
  })

  it('keeps the tab and panel when browser initialization fails', async () => {
    const creation = deferred<DesktopBrowserState>()
    const f = fixture()
    f.options.browser.ensureSession = () => creation.promise
    const tab = manualBrowser(f.panel)
    const starting = f.panel.ensureBrowserSession(null, tab.browserKey)
    const closing = f.panel.closeTab(tab.id)
    creation.reject(new Error('initialization failed'))
    await expect(starting).rejects.toThrow('initialization failed')
    expect(await closing).toBe(false)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([tab.id])
    expect(f.host.getState().open).toBe(true)
  })

  it('releases a late manual session after its task is discarded during close', async () => {
    const creation = deferred<DesktopBrowserState>()
    const sessions = new Set<string>()
    const f = fixture()
    f.options.browser.ensureSession = () => creation.promise
    f.options.browser.close = async (id) => {
      sessions.delete(id)
    }
    const tab = manualBrowser(f.panel)
    const starting = f.panel.ensureBrowserSession(null, tab.browserKey)
    const closing = f.panel.closeTab(tab.id)
    f.panel.discardConversation('task-a')
    sessions.add('late-session')
    creation.resolve(state('late-session'))
    await starting
    expect(await closing).toBe(true)
    expect(sessions.size).toBe(0)
    expect(f.panel.allTabs.value).toEqual([])
    expect(f.host.getState().open).toBe(true)
  })

  it('keeps the panel open while another browser close is pending or failed', async () => {
    const firstClose = deferred<void>()
    const secondClose = deferred<void>()
    const f = fixture()
    f.options.browser.close = id => id === 'first' ? firstClose.promise : secondClose.promise
    const first = manualBrowser(f.panel)
    const second = manualBrowser(f.panel)
    f.panel.retainBrowserSession(state('first'), first.browserKey)
    f.panel.retainBrowserSession(state('second'), second.browserKey)
    const closingFirst = f.panel.closeTab(first.id)
    const closingSecond = f.panel.closeTab(second.id)
    secondClose.resolve()
    expect(await closingSecond).toBe(true)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([first.id])
    expect(f.host.getState().open).toBe(true)
    firstClose.reject(new Error('release failed'))
    expect(await closingFirst).toBe(false)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([first.id])
    expect(f.host.getState().open).toBe(true)
  })
})

function multiDirSpace(): LocalSpace {
  const now = '2026-10-14T00:00:00.000Z'
  return {
    id: 'space-a',
    name: 'Workspace',
    icon: 'folder',
    iconColor: 'default',
    memoryScope: 'space_only',
    activeRunCount: 0,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    primaryDirectory: {
      id: 'dir-1',
      spaceId: 'space-a',
      root: '/workspace/one',
      canonicalRoot: '/workspace/one',
      revision: 1,
      accessGrantedAt: now,
      resourcesTrustedAt: now,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    additionalDirectories: [{
      id: 'dir-2',
      spaceId: 'space-a',
      root: '/workspace/two',
      canonicalRoot: '/workspace/two',
      revision: 1,
      accessGrantedAt: now,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    }],
  }
}

it('closes a document without removing its still-existing row from the tree anchor', async () => {
  const space = multiDirSpace()
  const { panel } = fixture({ spaces: shallowRef([space]) })
  panel.openFiles(space.id)
  const tab = panel.activeTab.value!
  if (tab.kind !== 'files')
    throw new Error('Expected a file tab')
  panel.selectFile(tab.id, 'src/doc.txt')
  const treeView = { treeVisible: true, treeWidth: 286, sidebar: 'files', expandedKeys: ['src'], anchor: { key: 'src/doc.txt', offset: 5 } }
  panel.updateTreeView(tab, treeView, true)
  expect(await panel.closeDocuments(tab.id, ['src/doc.txt'])).toBe(true)
  expect(panel.snapshot().tabs[0]).toMatchObject({ target: { path: '' }, documents: [], treeView })
})

describe('standalone context window resource creation', () => {
  function connectHost(panel: ReturnType<typeof useTaskResourcePanel>, canMove: (tab: ReturnType<typeof useTaskResourcePanel>['allTabs']['value'][number]) => boolean = tab => tab.kind !== 'view') {
    const windows = new Set<string>()
    const focused: string[] = []
    let closeRequest: ((id: string) => Promise<boolean>) | undefined
    panel.connectGroupWindows({
      open: async (id) => { windows.add(id) },
      has: id => windows.has(id),
      close: (id) => { windows.delete(id) },
      focus: (id) => { focused.push(id) },
      onCloseRequest: (listener) => {
        closeRequest = listener
        return () => {
          closeRequest = undefined
        }
      },
      onClosing: () => () => {},
      canPresent: canMove,
      canMove,
    })
    return {
      windows,
      focused,
      async requestClose(id: string) {
        const ok = await closeRequest?.(id)
        if (ok)
          windows.delete(id)
        return !!ok
      },
    }
  }

  it('focuses an adopted terminal in its original window only for the task owning the draft receipt', async () => {
    const activeConversationId = shallowRef<string | null>(null)
    const f = fixture({ activeConversationId, activeDraftId: shallowRef('draft') })
    const host = connectHost(f.panel)
    const session = { id: crypto.randomUUID(), cwd: '/example' }
    f.options.terminal.api.create = async () => session
    await f.panel.addTerminal()
    const id = `terminal:${session.id}`
    await f.panel.transferTab(id, 'new')
    const group = f.panel.groupOf(id)
    expect(group).not.toBe('main')
    await f.panel.closePanel(null)
    host.focused.length = 0
    const event = { ...session, action: 'show', conversationId: 'task-a' } as const
    f.present(event)
    expect(f.panel.groupActiveTab(group)?.scope).toBe('draft:draft')
    f.panel.adoptDraft('draft', 'task-a')
    activeConversationId.value = 'task-b'
    f.present(event)
    expect(host.focused).toEqual([])
    activeConversationId.value = 'task-a'
    f.present(event)
    expect(host.focused).toEqual([group])
    expect(f.panel.focusedTab.value).toMatchObject({ id, scope: 'task:task-a' })
    expect(f.panel.isOpen.value).toBe(false)
    expect(f.panel.allTabs.value).toHaveLength(1)
    f.present({ ...event, action: 'close' })
    await nextTick()
    expect(host.windows.has(group)).toBe(false)
  })

  it('adopts pending launcher targets on draft commit and invalidates discarded drafts and tasks', async () => {
    const { panel } = fixture()
    const context = { groupId: 'main', scope: 'draft:pending' } as const
    panel.adoptDraft('pending', 'a')
    expect(panel.resolveContextTarget(context)).toEqual({ groupId: 'main', scope: 'task:a' })
    panel.discardConversation('a')
    expect(panel.resolveContextTarget(context)).toBeNull()
    await panel.discardDraft('other')()
    expect(panel.resolveContextTarget({ groupId: 'main', scope: 'draft:other' })).toBeNull()
  })

  it('opens built-in resources in the initiating window without opening main and closes with the last tab', async () => {
    const space = multiDirSpace()
    const singleDirSpace: LocalSpace = { ...space, additionalDirectories: [] }
    const spaces = shallowRef<readonly LocalSpace[]>([singleDirSpace])
    const activeSpace = shallowRef<LocalSpace | null>(singleDirSpace)
    const f = fixture({ spaces, activeSpace })
    const host = connectHost(f.panel)

    expect(await f.panel.transferGroup('main', 'new')).toBe(true)
    const groupId = f.panel.groupIds.value[0]!
    expect(f.host.getState().open).toBe(false)

    const controller = new WorkbenchController(new ContributionRegistry(), undefined, undefined, f.panel.resolveContextTarget)
    registerResourceContributions(controller.registry, () => f.panel, () => 'en-US')
    const { launch } = f.scope.run(() => useWorkbenchLaunchers(controller, () => ({ groupId, scope: f.panel.scope.value })))!
    f.options.terminal.api.create = async () => ({ id: 'pty', cwd: '/workspace/one' })
    const kinds = ['browser', 'changes', 'files', 'terminal']
    for (const kind of kinds) {
      expect(await launch(kind)).toBe(true)
      expect(f.panel.groupActiveTab(groupId)?.kind).toBe(kind)
      expect(f.panel.tabs.value).toEqual([])
      expect(f.host.getState().open).toBe(false)
    }
    const tabs = f.panel.groupTabs(groupId)
    expect(tabs.map(tab => tab.kind)).toEqual(kinds)
    for (const tab of tabs)
      expect(await f.panel.closeTab(tab.id)).toBe(true)
    await nextTick()
    expect(f.panel.groupIds.value).toEqual([])
    expect(host.windows.size).toBe(0)
    expect(await launch('browser')).toBe(false)
    expect(f.panel.allTabs.value).toEqual([])
    await controller.dispose()
  })

  it('disposes a late terminal instead of inserting it into main after its window closed', async () => {
    const f = fixture()
    const host = connectHost(f.panel)
    await f.panel.transferGroup('main', 'new')
    const groupId = f.panel.groupIds.value[0]!
    const gate = deferred<{ id: string, cwd: string }>()
    const closed: string[] = []
    f.options.terminal.api.create = () => gate.promise
    f.options.terminal.api.close = async (id) => {
      closed.push(id)
    }
    const pending = f.panel.addTerminal(groupId)
    expect(await host.requestClose(groupId)).toBe(true)
    gate.resolve({ id: 'late', cwd: '/workspace' })
    await pending
    f.panel.addBrowser(groupId)
    expect(closed).toEqual(['late'])
    expect(f.panel.allTabs.value).toEqual([])
    expect(f.host.getState().open).toBe(false)
  })

  it('remembers the initiating standalone window across asynchronous terminal creation and file space picker selection', async () => {
    const space = multiDirSpace()
    const task = shallowRef<string | null>('task-a')
    const f = fixture({
      activeConversationId: task,
      spaces: shallowRef([space]),
      activeSpace: shallowRef(space),
    })
    const host = connectHost(f.panel)
    expect(await f.panel.transferGroup('main', 'new')).toBe(true)
    const groupId = f.panel.groupIds.value[0]!

    // 1. Async terminal resolves after switching main task -> still lands and activates in groupId without opening main.
    const firstGate = deferred<{ id: string, cwd: string }>()
    const secondGate = deferred<{ id: string, cwd: string }>()
    let count = 0
    f.options.terminal.api.create = () => (++count === 1 ? firstGate.promise : secondGate.promise)
    const firstTerminal = f.panel.addTerminal(groupId)
    task.value = 'task-b'
    firstGate.resolve({ id: 'pty-1', cwd: '/workspace/one' })
    await firstTerminal
    expect(f.panel.groupActiveTab(groupId)?.id).toBe('terminal:pty-1')
    expect(f.host.getState().open).toBe(false)

    // 2. Second async terminal resolves after another tab is added to the same standalone window -> lands in groupId without stealing selection.
    const secondTerminal = f.panel.addTerminal(groupId)
    f.panel.addBrowser(groupId)
    const activeBrowser = f.panel.groupActiveTab(groupId)!
    secondGate.resolve({ id: 'pty-2', cwd: '/workspace/one' })
    await secondTerminal
    expect(f.panel.groupTabs(groupId).map(tab => tab.id)).toContain('terminal:pty-2')
    expect(f.panel.groupActiveTab(groupId)?.id).toBe(activeBrowser.id)
    expect(f.host.getState().open).toBe(false)

    // 3. File space picker remembers initiating groupId and places selected directory into that window.
    f.panel.requestFiles(groupId)
    expect(f.panel.fileSpacePickerOpen.value).toBe(true)
    expect(f.panel.fileSpacePickerGroup.value).toBe(groupId)
    f.panel.openFiles(space.id, 'dir-2', f.panel.fileSpacePickerGroup.value)
    f.panel.setFileSpacePickerOpen(false)
    expect(f.panel.groupActiveTab(groupId)).toMatchObject({ kind: 'files', rootName: 'two' })
    expect(f.host.getState().open).toBe(false)

    // 4. Closing the standalone window while picker is open dismisses the picker and resets target group.
    f.panel.requestFiles(groupId)
    expect(f.panel.fileSpacePickerOpen.value).toBe(true)
    f.options.terminal.confirmClose = async () => true
    expect(await host.requestClose(groupId)).toBe(true)
    await nextTick()
    expect(f.panel.fileSpacePickerOpen.value).toBe(false)
    expect(f.panel.fileSpacePickerGroup.value).toBe('main')
  })

  it('uses main only for resources that cannot be presented in the requested window', async () => {
    const f = fixture()
    const host = connectHost(f.panel, tab => tab.kind !== 'view')
    expect(await f.panel.transferGroup('main', 'new')).toBe(true)
    const groupId = f.panel.groupIds.value[0]!
    host.focused.length = 0

    f.panel.openView('ext-view', 'Extension View', undefined, false, groupId)
    expect(f.panel.groupTabs(groupId)).toEqual([])
    expect(f.panel.activeTab.value?.id).toBe('ext-view')
    expect(f.host.getState().open).toBe(true)
    expect(host.focused).toEqual(['main'])
  })
})
