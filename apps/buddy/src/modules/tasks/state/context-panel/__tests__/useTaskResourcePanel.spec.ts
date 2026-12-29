import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { DesktopBrowserChildTab } from '@buddy-shared/browser/browserDesktopApi'
import type { TaskFile } from '@buddy-shared/files/taskFileApi'
import type { LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { useTaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { deferred } from '../../../../../../__tests__/deferred'
import { contextPanelFixture } from './contextPanelFixture'

function fixture(spaces: readonly LocalSpace[] = []) {
  const activeConversationId = shallowRef<string | null>('conversation')
  const gate = deferred<DesktopBrowserState>()
  let sessionOpen = true
  let detachedClose!: Parameters<DesktopBrowserApi['onDetachedPageClosed']>[0]
  let childOpened!: Parameters<DesktopBrowserApi['onChildTabOpened']>[0]
  let stateChanged!: Parameters<DesktopBrowserApi['onStateChanged']>[0]
  const browser: Parameters<typeof useTaskResourcePanel>[0]['browser'] = {
    navigate: async (sessionId, url) => ({ sessionId, conversationId: 'conversation', url } as DesktopBrowserState),
    onStateChanged(listener) {
      stateChanged = listener
      return () => {}
    },
    onChildTabOpened(listener) {
      childOpened = listener
      return () => {}
    },
    onDetachedPageClosed(listener) {
      detachedClose = listener
      return () => {}
    },
    onGuestsChanged: () => () => {},
    listGuests: async () => [],
    listDetachedSessions: async () => [],
    revealAgentPage: async () => { throw new Error('Unexpected browser handoff') },
    chooseHtml: async () => null,
    setManualTabTask: async () => {},
    ensureSession: () => gate.promise,
    close: async () => { sessionOpen = false },
    openFile: async () => { throw new Error('Unexpected file link') },
    openArtifact: async () => { throw new Error('preview unavailable') },
  }
  const runOutputs = shallowRef<readonly LocalRunOutput[]>([{
    runId: 'run',
    createdAt: '2026-09-08T00:00:00.000Z',
    sourceToolCallId: 'tool',
    artifacts: [{ artifactId: 'html', conversationId: 'conversation', createdAt: '2026-09-08T00:00:00.000Z', kind: 'file', mimeType: 'text/html', name: 'page.html', path: '/workspace/page.html', previewUrl: null, runId: 'run', sizeBytes: 10, sourceArtifactId: null, sourceToolCallId: 'tool', updatedAt: '2026-09-08T00:00:00.000Z' }],
  }])
  const mode = shallowRef<'task' | 'space' | 'independent'>('task')
  const { scope, options } = contextPanelFixture({ activeConversationId, mode, scopeSpaceIds: shallowRef(new Map([['task:conversation', 'space'], ['task:other', 'space']])) })
  const files = { resolve: async ({ conversationId, href }: { conversationId: string, href: string }): Promise<TaskFile> => ({ target: { conversationId, path: `/workspace/${href}` }, name: href, kind: 'file', mimeType: 'application/octet-stream', sizeBytes: 10, updatedAt: '2026-09-08T00:00:00.000Z' }) }
  const documents: string[] = []
  const fileOpening = { ensureReady: async () => {}, resolve: resolveBuiltinFileOpening, open: vi.fn(async () => {}) }
  const openFile = vi.fn<Parameters<typeof useTaskResourcePanel>[0]['openFile']>(async (file, _source, provider) => {
    documents.push(`${file.name}:${provider?.id}`)
  })
  const guestCatalog = new BrowserGuestCatalog(browser)
  onTestFinished(() => guestCatalog.dispose())
  const linkOpening = shallowRef<'in-app' | 'system'>('in-app')
  const panel = scope.run(() => useTaskResourcePanel({ ...options, guestCatalog, autoCollapse: shallowRef(false), linkOpening, spaces: shallowRef(spaces), activeRunId: shallowRef(null), browser, changeSets: shallowRef([]), runOutputs, files, fileOpening, openFile }))!
  const release = () => gate.resolve({ sessionId: 'session', conversationId: 'conversation' } as DesktopBrowserState)
  return { activeConversationId, mode, linkOpening, browser, panel, detachedClose, childOpened, stateChanged, release, runOutputs, scope, files, documents, fileOpening, openFile, onError: options.onError, sessionOpen: () => sessionOpen }
}

function browserPage(sessionId: string, conversationId: string | null = null): DesktopBrowserState {
  return {
    sessionId,
    pageId: `page-${sessionId}`,
    conversationId,
    profileMode: 'default',
    title: sessionId,
    url: `https://example.com/${sessionId}`,
    security: { kind: 'secure', origin: 'https://example.com' },
    canGoBack: false,
    canGoForward: false,
    controller: 'human',
    controlEpoch: 0,
    error: null,
    status: 'ready',
    visible: true,
    zoomFactor: 1,
  }
}

function childTab(source: DesktopBrowserState, browserKey: string, background = false): DesktopBrowserChildTab {
  return {
    source: { sessionId: source.sessionId, pageId: source.pageId },
    state: { ...browserPage(`session-${browserKey}`), profileMode: source.profileMode, visible: false },
    browserKey,
    background,
  }
}

describe('browser recovery', () => {
  it('saves a sanitized destination without saving private tabs or their selection and slots', () => {
    const f = fixture()
    f.panel.addBrowser()
    const normal = f.panel.activeTab.value!
    if (normal.kind !== 'browser')
      throw new Error('Expected browser')
    f.panel.retainBrowserSession({ ...browserPage('normal'), title: 'Sensitive title', url: 'https://example.org/a?page=2&access_token=private&clientSecret=private#token=private' }, normal.browserKey)
    f.panel.addBrowser()
    const other = f.panel.activeTab.value!
    if (other.kind !== 'browser')
      throw new Error('Expected browser')
    f.panel.retainBrowserSession({ ...browserPage('private'), profileMode: 'incognito' }, other.browserKey)
    f.panel.place([normal.id, other.id], 'window', undefined, other.id)
    const saved = f.panel.snapshot()
    expect(saved.tabs).toMatchObject([{ id: normal.id, restore: { kind: 'web', url: 'https://example.org/a?page=2' } }])
    expect(saved.groups).toMatchObject([{ tabs: [normal.id] }])
    const text = JSON.stringify(saved)
    expect(text).not.toContain(other.id)
    expect(text).not.toContain('private')
    expect(text).not.toContain('Sensitive title')
  })

  it('rejects cross-task local restores and never replays credentials, raw file URLs or active content from disk', () => {
    const f = fixture()
    const tab = { id: 'browser:conversation', kind: 'browser', scope: 'task:conversation', conversationId: 'conversation' }
    f.panel.restoreTab({ ...tab, restore: { kind: 'file', target: { conversationId: 'other', path: '/tmp/other.html' } } })
    expect(f.panel.allTabs.value).toEqual([])
    for (const [i, url] of ['https://user:secret@example.org/', 'https://example.org/?code=private', 'file:///tmp/a.html', 'javascript:alert(1)'].entries()) {
      f.panel.restoreTab({ ...tab, id: `browser:conversation:${i}`, browserKey: String(i), restore: { kind: 'web', url } })
    }
    const saved = f.panel.snapshot()
    expect(saved.tabs).toHaveLength(4)
    expect(JSON.stringify(saved)).not.toContain('restore')
  })

  it('does not replay a saved destination over an already live guest', async () => {
    const f = fixture()
    const old = { id: 'browser:manual:live', kind: 'browser', scope: 'task:conversation', conversationId: null, browserKey: 'live', restore: { kind: 'web', url: 'https://example.org/old' } }
    f.panel.restoreTab(old)
    const current = browserPage('live')
    f.browser.ensureSession = async () => current
    expect(await f.panel.ensureBrowserSession(null, 'live')).toEqual(current)
  })
})

describe('browser child tabs', () => {
  it('adopts the attached page to the right of its opener and routes later states by session', () => {
    const f = fixture()
    const source = browserPage('source', 'conversation')
    source.profileMode = 'incognito'
    f.panel.openBrowser()
    f.panel.retainBrowserSession(source)
    f.panel.openView('right', 'Right')
    f.panel.selectTab('browser:conversation')
    const child = childTab(source, 'child')
    f.stateChanged({ ...child.state, title: '', url: 'about:blank' })
    expect(f.panel.activeBrowserState.value).toEqual(source)
    f.childOpened(child)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['browser:conversation', 'browser:manual:child', 'right'])
    expect(f.panel.activeTab.value).toMatchObject({ conversationId: null, browserKey: 'child', scope: 'task:conversation' })
    expect(f.panel.activeBrowserState.value).toEqual(child.state)
    f.stateChanged({ ...source, title: 'Source updated' })
    expect(f.panel.activeBrowserState.value).toEqual(child.state)
    f.panel.selectTab('browser:conversation')
    f.stateChanged({ ...child.state, title: 'Child updated' })
    expect(f.panel.activeBrowserState.value?.title).toBe('Source updated')
    f.panel.selectTab('browser:manual:child')
    expect(f.panel.activeBrowserState.value?.title).toBe('Child updated')
    f.detachedClose(child.state)
    f.stateChanged(child.state)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['browser:conversation', 'right'])
    expect(f.panel.browserStates.value['browser:manual:child']).toBeUndefined()
  })

  it('preserves an implicit selection for a background request and never reopens a collapsed panel', async () => {
    const f = fixture()
    const source = browserPage('source', 'conversation')
    f.panel.restoreTab({ kind: 'browser', scope: 'task:conversation', conversationId: 'conversation', id: 'browser:conversation' })
    f.panel.retainBrowserSession(source)
    await f.panel.openPanel()
    f.childOpened(childTab(source, 'background', true))
    expect(f.panel.activeBrowserState.value).toEqual(source)
    await f.panel.closePanel()
    f.childOpened(childTab(source, 'late'))
    expect(f.panel.isOpen.value).toBe(false)
    expect(f.panel.activeBrowserState.value).toEqual(source)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['browser:conversation', 'browser:manual:late', 'browser:manual:background'])
  })

  it.each(['task', 'space', 'independent'] as const)('keeps the task of an inactive manual opener in %s mode', async (mode) => {
    const f = fixture()
    const source = browserPage('manual')
    const owners = new Map<string, string>()
    f.browser.setManualTabTask = async (sessionId, task) => {
      owners.set(sessionId, task)
    }
    f.panel.addBrowser()
    const original = f.panel.activeTab.value!
    if (original.kind !== 'browser')
      throw new Error('Expected a browser')
    f.panel.retainBrowserSession(source, original.browserKey)
    f.mode.value = mode
    f.activeConversationId.value = 'other'
    f.panel.openView('other', 'Other', { conversationId: 'other', runId: 'other-run' })
    f.childOpened(childTab(source, 'child'))
    await nextTick()
    expect(f.panel.activeTab.value?.id).toBe('other')
    expect(owners.get('session-child')).toBe('conversation')
    f.mode.value = 'task'
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['other'])
    f.activeConversationId.value = 'conversation'
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([original.id, 'browser:manual:child'])
    expect(f.panel.activeBrowserState.value).toEqual(source)
  })

  it('inserts after the pinned partition in the source window without changing the focused group', async () => {
    const f = fixture()
    const source = browserPage('source', 'conversation')
    f.panel.openView('ordinary', 'Ordinary')
    f.panel.openBrowser()
    f.panel.retainBrowserSession(source)
    f.panel.openView('pin', 'Pinned')
    f.panel.setTabPinned('browser:conversation', true)
    f.panel.setTabPinned('pin', true)
    f.panel.place(['ordinary', 'browser:conversation', 'pin'], 'window', undefined, 'browser:conversation')
    await f.panel.closePanel()
    f.childOpened(childTab(source, 'unfocused'))
    expect(f.panel.groupActiveTab('window')?.id).toBe('browser:conversation')
    f.panel.focusGroup('window')
    f.childOpened(childTab(source, 'front'))
    expect(f.panel.groupTabs('window').map(tab => tab.id)).toEqual(['browser:conversation', 'pin', 'browser:manual:front', 'browser:manual:unfocused', 'ordinary'])
    expect(f.panel.focusedTab.value?.id).toBe('browser:manual:front')
    expect(f.panel.tabs.value).toEqual([])
    expect(f.panel.isOpen.value).toBe(false)
  })

  it('releases newly created sessions for stale, closing and closed source pages', async () => {
    const f = fixture()
    const closed = new Set<string>()
    f.browser.close = async (sessionId) => {
      closed.add(sessionId)
    }
    const source = browserPage('source', 'conversation')
    f.panel.openBrowser()
    f.panel.retainBrowserSession(source)
    f.childOpened(childTab({ ...source, pageId: 'stale' }, 'stale'))
    expect(f.panel.activeBrowserState.value).toEqual(source)
    const closing = f.panel.closeTab('browser:conversation')
    f.childOpened(childTab(source, 'closing'))
    await closing
    f.childOpened(childTab(source, 'closed'))
    expect(closed).toEqual(new Set(['session-stale', 'session-closing', 'source', 'session-closed']))
    expect(f.panel.allTabs.value).toEqual([])
    expect(f.panel.browserStates.value).toEqual({})
  })
})

describe('resource panel operations', () => {
  it('resolves artifact links under the original task even when another task is active', async () => {
    const f = fixture()
    f.mode.value = 'independent'
    const artifact = { ...f.runOutputs.value[0]!.artifacts[0]!, name: 'readme.md', path: '/workspace/docs/readme.md', mimeType: 'text/markdown' }
    await f.panel.openArtifact(artifact)
    const id = f.panel.activeTab.value!.id
    f.activeConversationId.value = 'other'
    await f.panel.openDocumentLink(id, artifact, '../notes/part%20%231.md#intro')
    const [file, source] = f.openFile.mock.calls[0]!
    expect(file.target.conversationId).toBe(artifact.conversationId)
    expect(localFileLinkPath(file.name)).toBe('/workspace/notes/part #1.md')
    expect(source).toEqual({ conversationId: artifact.conversationId, runId: artifact.runId })
  })

  it.each(['ssh', 'wsl'] as const)('opens a bound %s link in the space editor and does not fall back to local previews outside the root', async (transport) => {
    const timestamp = '2026-09-08T00:00:00.000Z'
    const f = fixture([{
      id: 'space',
      name: 'Build',
      icon: 'folder',
      iconColor: 'default',
      memoryScope: 'space_only',
      activeRunCount: 0,
      additionalDirectories: [],
      createdAt: timestamp,
      updatedAt: timestamp,
      revokedAt: null,
      ...transport === 'ssh'
        ? { ssh: { alias: 'build', identity: 'a'.repeat(64), user: 'dev', uid: 1000, home: '/home/dev' } }
        : { wsl: { distributionName: 'Build', distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7', user: 'dev', uid: 1000, home: '/home/dev' } },
      primaryDirectory: { id: 'project', spaceId: 'space', root: '/workspace', canonicalRoot: '/workspace', revision: 1, createdAt: timestamp, updatedAt: timestamp, accessGrantedAt: timestamp, resourcesTrustedAt: timestamp, revokedAt: null },
    }])
    await f.panel.previewFile('/workspace/report.md')
    expect(f.panel.activeTab.value).toMatchObject({ kind: 'files', target: { spaceId: 'space', directoryId: 'project', revision: 1, path: 'report.md' } })
    await f.panel.previewFile('/outside/report.md')
    expect(f.documents).toEqual([])
    expect(f.panel.activeTab.value).toMatchObject({ kind: 'files', target: { path: 'report.md' } })
    expect(f.panel.allTabs.value).toHaveLength(1)
  })

  it('removes only the named native-closed page, even in an inactive task', () => {
    const f = fixture()
    f.panel.openBrowser()
    const original = { conversationId: 'conversation', sessionId: 'first', pageId: 'page' } as DesktopBrowserState
    f.panel.retainBrowserSession(original)
    f.activeConversationId.value = 'other'
    f.panel.openBrowser()
    const other = { ...original, conversationId: 'other', sessionId: 'second' }
    f.panel.retainBrowserSession(other)
    f.detachedClose({ sessionId: 'first', pageId: 'obsolete' })
    expect(f.panel.allTabs.value).toHaveLength(2)
    f.detachedClose(original)
    expect(f.panel.allTabs.value.map(tab => tab.id)).toEqual(['browser:other'])
    expect(f.panel.activeBrowserState.value).toEqual(other)
    expect(f.panel.browserStates.value['browser:conversation']).toBeUndefined()
    expect(f.sessionOpen()).toBe(true)
  })

  it.each(['web', 'file'] as const)('does not open a pending %s link in another task', async (kind) => {
    const f = fixture()
    f.runOutputs.value = []
    let navigated = false
    f.browser[kind === 'web' ? 'navigate' : 'openFile'] = async () => {
      navigated = true
      throw new Error('unexpected navigation')
    }
    const opening = kind === 'web' ? f.panel.openWebLink('https://example.com/') : f.panel.previewFile('page.html')
    f.activeConversationId.value = 'other'
    f.release()
    await opening
    expect(navigated).toBe(false)
    expect(f.panel.activeTab.value).toBeNull()
    expect(f.panel.activeBrowserState.value).toBeNull()
  })

  it.each(['web', 'file', 'artifact'] as const)('opens a %s target in the same task without replacing its detached default page', async (kind) => {
    const f = fixture()
    f.browser.ensureSession = async (conversationId, key) => ({ sessionId: key ?? 'default', conversationId } as DesktopBrowserState)
    f.browser.openFile = async (sessionId, target) => ({ sessionId, conversationId: target.conversationId, url: `file://${target.path}` } as DesktopBrowserState)
    f.browser.openArtifact = async (sessionId, id) => ({ sessionId, conversationId: 'conversation', url: `file:///artifacts/${id}` } as DesktopBrowserState)
    const original = { conversationId: 'conversation', runId: 'original' }
    await f.panel.openWebLink('https://original.example/', original)
    f.browser.listDetachedSessions = async () => ['default']
    const source = { ...original, runId: 'next' }
    let expected: string
    if (kind === 'web') {
      expected = 'https://next.example/'
      await f.panel.openWebLink(expected, source)
    }
    else if (kind === 'file') {
      expected = 'file:///workspace/other.html'
      await f.panel.previewFile('other.html', source)
    }
    else {
      const artifact = { ...f.runOutputs.value[0]!.artifacts[0]!, runId: source.runId }
      expected = `file:///artifacts/${artifact.artifactId}`
      await f.panel.openArtifact(artifact)
    }
    const [anchor, target] = f.panel.tabs.value
    expect(anchor).toMatchObject({ id: 'browser:conversation', source: original })
    expect(target).toMatchObject({ kind: 'browser', conversationId: source.conversationId, scope: 'task:conversation', source, browserKey: expect.any(String) })
    expect(f.panel.activeBrowserState.value).toMatchObject({ url: expected, conversationId: original.conversationId })
    expect(f.panel.activeBrowserState.value?.sessionId).not.toBe('default')
    expect(f.panel.browserStates.value[anchor!.id]?.url).toBe('https://original.example/')
    f.browser.listDetachedSessions = async () => []
    await f.panel.openWebLink('https://returned.example/', original)
    expect(f.panel.activeBrowserState.value).toMatchObject({ sessionId: 'default', url: 'https://returned.example/' })
    expect(f.panel.tabs.value).toHaveLength(2)
  })

  it('does not create a replacement page when a detached-location lookup outlives its task', async () => {
    const f = fixture()
    const locations = deferred<string[]>()
    f.release()
    f.browser.listDetachedSessions = vi.fn(() => locations.promise)
    const opening = f.panel.openWebLink('https://example.com/')
    await vi.waitFor(() => expect(f.browser.listDetachedSessions).toHaveBeenCalledOnce())
    f.activeConversationId.value = 'other'
    locations.resolve(['session'])
    await opening
    expect(f.panel.allTabs.value.map(tab => tab.id)).toEqual(['browser:conversation'])
    expect(f.panel.activeBrowserState.value).toBeNull()
  })

  it('opens an unregistered task HTML link without a bound space', async () => {
    const f = fixture()
    f.runOutputs.value = []
    f.browser.openFile = async (sessionId, target) => ({ sessionId, conversationId: 'conversation', url: `file://${target.path}` } as DesktopBrowserState)
    expect(f.panel.canPreviewFile('page.html')).toBe(true)
    const opening = f.panel.previewFile('page.html')
    f.release()
    await opening
    expect(f.panel.activeBrowserState.value?.url).toBe('file:///workspace/page.html')
  })

  it('opens a registered HTML link by its artifact identity', async () => {
    const href = 'page.html'
    const f = fixture()
    const output = f.runOutputs.value[0]!
    const artifact = { ...output.artifacts[0]!, path: '/previous-workspace/page.html' }
    f.runOutputs.value = [{ ...output, artifacts: [artifact] }]
    f.browser.openArtifact = async (sessionId, artifactId) => {
      if (artifactId !== artifact.artifactId)
        throw new Error('Unknown artifact')
      return { sessionId, conversationId: artifact.conversationId, url: `file://${artifact.path}` } as DesktopBrowserState
    }
    const opening = f.panel.previewFile(href)
    f.release()
    await opening
    expect(f.panel.activeTab.value).toMatchObject({ kind: 'browser', source: { conversationId: artifact.conversationId, runId: artifact.runId } })
    expect(f.panel.activeBrowserState.value?.url).toBe(`file://${artifact.path}`)
  })

  it('opens an artifact supplied by a child execution without a transcript lookup', async () => {
    const f = fixture()
    const artifact = { ...f.runOutputs.value[0]!.artifacts[0]!, runId: 'child-run' }
    f.runOutputs.value = []
    f.browser.openArtifact = async (sessionId, artifactId) => ({ sessionId, conversationId: 'conversation', url: `file:///workspace/${artifactId}.html` } as DesktopBrowserState)
    const opening = f.panel.openArtifact(artifact)
    f.release()
    await opening
    expect(f.panel.activeTab.value).toMatchObject({ kind: 'browser', source: { runId: 'child-run' } })
    expect(f.panel.activeBrowserState.value?.url).toBe('file:///workspace/html.html')
  })

  it('does not guess between document artifacts with the same relative path', () => {
    const f = fixture()
    const output = f.runOutputs.value[0]!
    const artifact = { ...output.artifacts[0]!, name: 'report.md', path: '/workspace/report.md', mimeType: 'text/markdown' }
    f.runOutputs.value = [{ ...output, artifacts: [artifact, { ...artifact, artifactId: 'other', path: '/other/report.md' }] }]
    expect(f.panel.fileArtifact('report.md')).toBeNull()
    expect(f.panel.canPreviewFile('report.md')).toBe(true)
  })

  it.each(['task', 'independent'] as const)('discards a late file resolution after changing tasks in %s mode', async (mode) => {
    const f = fixture()
    f.mode.value = mode
    const pending = deferred<TaskFile>()
    f.files.resolve = () => pending.promise
    const opening = f.panel.previewFile('report.md')
    f.activeConversationId.value = 'other'
    pending.resolve({ target: { conversationId: 'conversation', path: '/workspace/report.md' }, name: 'report.md', kind: 'file', mimeType: 'text/markdown', sizeBytes: 8, updatedAt: '2026-09-08T00:00:00.000Z' })
    await opening
    expect(f.documents).toEqual([])
    expect(f.panel.tabs.value).toEqual([])
  })

  it('cancels a file open queued behind another view close after changing tasks', async () => {
    const f = fixture()
    f.panel.toggle()
    const registry = new ContributionRegistry()
    registry.register('files', scope => scope.view({ id: 'file', renderer: 'file', label: 'File', locations: ['context'], supports: () => true, multiple: true }))
    const entered = deferred<void>()
    const gate = deferred<boolean>()
    const controller = new WorkbenchController(registry, async () => {
      entered.resolve()
      return gate.promise
    })
    const old = (await controller.open({ scheme: 'task-file', id: 'old', data: {} }, 'Old', { location: 'context' }))!
    const closing = controller.close(old)
    await entered.promise
    const queued = deferred<void>()
    f.openFile.mockImplementation(async (file, _source, _provider, _current, signal) => {
      const pending = controller.open({ scheme: 'task-file', id: file.target.path, data: {} }, file.name, { location: 'context', signal })
      queued.resolve()
      await pending
    })
    const opening = f.panel.previewFile('report.md')
    await queued.promise
    f.activeConversationId.value = 'other'
    gate.resolve(true)
    await Promise.all([closing, opening])
    expect(Object.values(controller.layout.views)).toEqual([])
    expect(f.onError).not.toHaveBeenCalled()
    await controller.dispose()
  })

  it('updates the owning manual session across task changes without changing another tab', async () => {
    const f = fixture()
    f.activeConversationId.value = null
    f.panel.addBrowser()
    const first = f.panel.activeTab.value!
    f.panel.addBrowser()
    const second = f.panel.activeTab.value!
    if (first.kind !== 'browser' || second.kind !== 'browser')
      throw new Error('Expected browser tabs')
    const firstState = { conversationId: null, sessionId: 'first-session', title: 'First' } as DesktopBrowserState
    const secondState = { conversationId: null, sessionId: 'second-session', title: 'Second' } as DesktopBrowserState
    f.activeConversationId.value = 'other'
    f.panel.retainBrowserSession(firstState, first.browserKey)
    f.panel.retainBrowserSession(secondState, second.browserKey)
    f.panel.updateBrowserState({ ...firstState, title: 'Late first update' })
    await nextTick()
    expect(f.panel.activeBrowserState.value).toBeNull()
    expect(f.panel.tabs.value).toEqual([])
    f.activeConversationId.value = null
    expect(f.panel.activeBrowserState.value).toEqual(secondState)
    f.panel.selectTab(first.id)
    expect(f.panel.activeBrowserState.value).toEqual({ ...firstState, title: 'Late first update' })
    expect(f.sessionOpen()).toBe(true)
  })

  it('restores a failed manual close after changing tasks without taking focus', async () => {
    const f = fixture()
    const closing = deferred<void>()
    f.browser.close = () => closing.promise
    f.panel.addBrowser()
    const tab = f.panel.activeTab.value!
    if (tab.kind !== 'browser')
      throw new Error('Expected a browser tab')
    f.panel.retainBrowserSession({ conversationId: null, sessionId: 'manual-session' } as DesktopBrowserState, tab.browserKey)
    const result = f.panel.closeTab(tab.id)
    f.activeConversationId.value = 'other'
    f.panel.addBrowser()
    const selected = f.panel.activeTab.value
    closing.reject(new Error('close failed'))
    expect(await result).toBe(false)
    expect(f.panel.activeTab.value).toEqual(selected)
    expect(f.panel.tabs.value.map(tab => tab.id)).not.toContain(tab.id)
    f.activeConversationId.value = 'conversation'
    expect(f.panel.activeTab.value?.id).toBe(tab.id)
  })

  it('releases task-owned manual sessions on deletion and rejects late results for the deleted task', async () => {
    const f = fixture()
    const sessions = new Set(['first-session', 'second-session', 'late-session'])
    f.browser.close = async (id?: string) => {
      sessions.delete(id!)
    }
    f.panel.addBrowser()
    const first = f.panel.activeTab.value!
    f.panel.addBrowser()
    const late = f.panel.activeTab.value!
    f.activeConversationId.value = 'other'
    f.panel.addBrowser()
    const second = f.panel.activeTab.value!
    if (first.kind !== 'browser' || second.kind !== 'browser' || late.kind !== 'browser')
      throw new Error('Expected browser tabs')
    f.panel.retainBrowserSession({ conversationId: null, sessionId: 'first-session' } as DesktopBrowserState, first.browserKey)
    f.panel.retainBrowserSession({ conversationId: null, sessionId: 'second-session' } as DesktopBrowserState, second.browserKey)
    f.panel.discardConversation('conversation')
    f.panel.retainBrowserSession({ conversationId: null, sessionId: 'late-session' } as DesktopBrowserState, late.browserKey)
    f.panel.restoreTab(first)
    await nextTick()
    expect([...sessions]).toEqual(['second-session'])
    expect(f.panel.tabs.value).toEqual([second])
    f.activeConversationId.value = 'conversation'
    expect(f.panel.tabs.value).toEqual([])
  })

  it('closes an uninitialized manual tab and releases its late session without restoring the tab', async () => {
    const f = fixture()
    f.panel.addBrowser()
    const tab = f.panel.activeTab.value!
    expect(await f.panel.closeTab(tab.id)).toBe(true)
    if (tab.kind !== 'browser')
      throw new Error('Expected a browser tab')
    f.panel.retainBrowserSession({ sessionId: 'session', conversationId: null } as DesktopBrowserState, tab.browserKey)
    await nextTick()
    expect(f.sessionOpen()).toBe(false)
    expect(f.panel.tabs.value).toEqual([])
  })

  it('does not close a browser reopened while its old close awaits the session', async () => {
    const f = fixture()
    f.panel.openBrowser()
    const closing = f.panel.closeTab('browser:conversation')
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['browser:conversation'])
    f.panel.openBrowser()
    f.release()
    expect(await closing).toBe(false)
    expect(f.sessionOpen()).toBe(true)
    expect(f.panel.activeTab.value?.id).toBe('browser:conversation')
  })

  it('finishes an explicit close across navigation when its tab has not been reopened', async () => {
    const f = fixture()
    f.panel.openBrowser()
    const closing = f.panel.closeTab('browser:conversation')
    f.activeConversationId.value = 'other'
    f.activeConversationId.value = 'conversation'
    f.release()
    await closing
    await nextTick()
    expect(f.sessionOpen()).toBe(false)
    expect(f.panel.tabs.value).toEqual([])
  })

  it('preserves the browser on close failure and reports a failed open without changing the selected opener', async () => {
    const f = fixture()
    f.browser.close = async () => {
      throw new Error('close failed')
    }
    f.panel.openBrowser()
    const closing = f.panel.closeTab('browser:conversation')
    f.release()
    expect(await closing).toBe(false)
    expect(f.panel.activeTab.value?.kind).toBe('browser')
    await f.panel.openArtifact('html')
    expect(f.onError).toHaveBeenCalled()
    expect(f.panel.activeTab.value?.kind).toBe('browser')
    expect(await f.panel.closeTab('browser:conversation')).toBe(false)
    expect(f.panel.activeTab.value?.kind).toBe('browser')
    expect(f.panel.tabs.value.map(tab => tab.kind)).toEqual(['browser'])
  })

  it('opens a web link in a new independent in-app tab without overwriting existing browser tabs or preferences', async () => {
    const f = fixture()
    const windowOpen = vi.fn()
    vi.stubGlobal('window', { open: windowOpen })
    try {
      f.browser.ensureSession = async (conversationId, key) => ({ sessionId: key ?? 'default', conversationId } as DesktopBrowserState)
      const original = { conversationId: 'conversation', runId: 'run-1' }
      const nextSource = { conversationId: 'conversation', runId: 'run-2' }

      await f.panel.openWebLink('https://original.example/', original)
      expect(f.panel.tabs.value.map(tab => tab.id)).toEqual(['browser:conversation'])
      expect(f.panel.activeBrowserState.value).toMatchObject({ sessionId: 'default', url: 'https://original.example/' })

      await f.panel.openWebLink('https://second.example/', nextSource, 'in-app-new-tab')
      await f.panel.openWebLink('https://third.example/', nextSource, 'in-app-new-tab')

      expect(f.panel.tabs.value).toHaveLength(3)
      const [firstTab, secondTab, thirdTab] = f.panel.tabs.value
      expect(firstTab).toMatchObject({ id: 'browser:conversation', source: original })
      expect(secondTab).toMatchObject({ kind: 'browser', conversationId: 'conversation', scope: 'task:conversation', source: nextSource, browserKey: expect.any(String) })
      expect(thirdTab).toMatchObject({ kind: 'browser', conversationId: 'conversation', scope: 'task:conversation', source: nextSource, browserKey: expect.any(String) })
      expect(secondTab!.id).not.toBe(thirdTab!.id)
      expect(f.panel.browserStates.value[firstTab!.id]).toMatchObject({ sessionId: 'default', url: 'https://original.example/' })
      expect(f.panel.browserStates.value[secondTab!.id]).toMatchObject({ url: 'https://second.example/' })
      expect(f.panel.browserStates.value[thirdTab!.id]).toMatchObject({ url: 'https://third.example/' })
      expect(f.panel.activeTab.value?.id).toBe(thirdTab!.id)
      expect(f.linkOpening.value).toBe('in-app')
      expect(windowOpen).not.toHaveBeenCalled()
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('routes one-off system and in-app-new-tab actions without mutating the global linkOpening preference', async () => {
    const f = fixture()
    const windowOpen = vi.fn()
    vi.stubGlobal('window', { open: windowOpen })
    try {
      f.browser.ensureSession = async (conversationId, key) => ({ sessionId: key ?? 'default', conversationId } as DesktopBrowserState)

      await f.panel.openWebLink('https://external-once.example/', undefined, 'system')
      expect(windowOpen).toHaveBeenCalledWith('https://external-once.example/', '_blank', 'noopener,noreferrer')
      expect(f.panel.tabs.value).toEqual([])
      expect(f.linkOpening.value).toBe('in-app')

      f.linkOpening.value = 'system'
      await f.panel.openWebLink('https://default-system.example/')
      expect(windowOpen).toHaveBeenLastCalledWith('https://default-system.example/', '_blank', 'noopener,noreferrer')
      expect(f.panel.tabs.value).toEqual([])

      await f.panel.openWebLink('https://in-app-once.example/', { conversationId: 'conversation', runId: 'run-1' }, 'in-app-new-tab')
      expect(f.panel.tabs.value).toHaveLength(1)
      expect(f.panel.tabs.value[0]).toMatchObject({ kind: 'browser', conversationId: 'conversation', browserKey: expect.any(String) })
      expect(f.panel.activeBrowserState.value).toMatchObject({ url: 'https://in-app-once.example/' })
      expect(f.linkOpening.value).toBe('system')
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects non-http web link URLs across all open modes', async () => {
    const f = fixture()
    const windowOpen = vi.fn()
    const navigate = vi.fn(async () => {
      throw new Error('unexpected navigate')
    })
    f.browser.navigate = navigate
    vi.stubGlobal('window', { open: windowOpen })
    try {
      for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'mailto:a@b.com']) {
        await f.panel.openWebLink(bad, undefined, 'default')
        await f.panel.openWebLink(bad, undefined, 'in-app-new-tab')
        await f.panel.openWebLink(bad, undefined, 'system')
      }
      expect(windowOpen).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
      expect(f.panel.tabs.value).toEqual([])
    }
    finally {
      vi.unstubAllGlobals()
    }
  })
})
