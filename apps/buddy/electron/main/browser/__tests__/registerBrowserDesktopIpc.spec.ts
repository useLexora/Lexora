import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { BrowserHost } from '../BrowserHost'
import type { RegisterBrowserDesktopIpcOptions } from '../registerBrowserDesktopIpc'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC_CHANNELS } from '../../../shared/desktopApi'
import { BrowserHostError } from '../BrowserHostError'
import { BrowserPasswords } from '../BrowserPasswords'
import { registerBrowserDesktopIpc } from '../registerBrowserDesktopIpc'

const electron = vi.hoisted(() => ({
  fromId: vi.fn(),
  fromPartition: vi.fn(),
  showOpenDialog: vi.fn(),
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>(),
}))
vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.0' },
  clipboard: { writeText: vi.fn() },
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: {
    handle: vi.fn((channel, handler) => electron.handlers.set(channel, handler)),
    removeHandler: vi.fn((channel: string) => electron.handlers.delete(channel)),
  },
  session: { fromPartition: electron.fromPartition },
  webContents: { fromId: electron.fromId },
}))

const sessionId = 'd86be868-6a84-45da-90aa-ff61f3c88f85'
const state = {
  zoomFactor: 1,
  canGoBack: false,
  canGoForward: false,
  controller: 'human',
  controlEpoch: 0,
  conversationId: 'conversation-1',
  error: null,
  pageId: '0329d6c4-9b70-480d-863f-b3ef79054e3f',
  profileMode: 'default',
  security: { kind: 'blank', origin: null },
  sessionId,
  status: 'idle',
  title: '',
  url: 'about:blank',
  visible: false,
} as const

beforeEach(() => {
  electron.handlers.clear()
  vi.resetAllMocks()
})

function fixture(
  host: unknown,
  resolveArtifactEntry: RegisterBrowserDesktopIpcOptions['resolveArtifactEntry'] = async () => {
    throw new Error('unused')
  },
  resolveFileEntry: RegisterBrowserDesktopIpcOptions['resolveFileEntry'] = async () => { throw new Error('unused') },
  presentation?: RegisterBrowserDesktopIpcOptions['presentation'],
  passwords?: BrowserPasswords,
) {
  const mainFrame = {}
  const webContents = { mainFrame, focusedFrame: mainFrame, isFocused: () => true }
  registerBrowserDesktopIpc({
    passwords,
    presentation,
    data: {
      getSummary: async () => ({ cacheBytes: 0, cookieSiteCount: 0 }),
      clear: async () => ({ ok: true }),
      listSiteData: async () => [],
      clearSiteData: async () => ({ ok: true }),
    },
    screenshots: { capture: async () => { throw new Error('unused') } },
    getHost: () => Object.assign({ takeControl: vi.fn() }, host) as unknown as BrowserHost,
    getWindow: () => ({ webContents }) as unknown as BrowserWindow,
    resolveArtifactEntry,
    resolveFileEntry,
  })
  return { webContents, event: { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent }
}

describe('registerBrowserDesktopIpc', () => {
  it('limits original tab selection to a trusted task and keeps backend details out of the bridge', async () => {
    const browser = { source: 'chromium', instanceId: 'local', generation: 1, capabilities: ['read'] }
    const page = { browser, tabId: 'taabbcc001122', referenceId: 'page-1', title: 'Example', origin: 'https://example.test' }
    const runtime = {
      discoverForUser: vi.fn().mockResolvedValue([page]),
      isReferenceCurrent: (id: string, task: string) => task === 'task' && id === page.referenceId,
      discardReferences: vi.fn(),
      revokeSource: vi.fn(),
    }
    const { event, webContents } = fixture({ runtime })
    const discover = DESKTOP_IPC_CHANNELS.browserDiscoverForUser
    const check = DESKTOP_IPC_CHANNELS.browserCheckReferences
    const discard = DESKTOP_IPC_CHANNELS.browserDiscardReferences
    const revoke = DESKTOP_IPC_CHANNELS.browserRevokeSource
    const request = { conversationId: 'task', source: 'chromium' }
    const untrusted = { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent
    for (const channel of [discover, check, discard, revoke])
      await expect(invoke(channel, untrusted, request)).rejects.toThrow('Untrusted Desktop IPC sender')
    for (const invalid of [{ source: 'chromium' }, { ...request, source: 'other' }, { ...request, url: 'https://example.test' }])
      await expect(invoke(discover, event, invalid)).rejects.toThrow()
    expect(runtime.discoverForUser).not.toHaveBeenCalled()
    await expect(invoke(discover, event, request)).resolves.toEqual([page])
    expect(runtime.discoverForUser).toHaveBeenCalledWith('chromium', 'task')
    for (const [code, response] of [['BROWSER_TARGET_UNAUTHORIZED', 'denied'], ['BROWSER_TARGET_AMBIGUOUS', 'ambiguous'], ['BROWSER_IN_USE', 'busy'], ['BROWSER_TARGET_NOT_FOUND', []]] as const) {
      runtime.discoverForUser.mockRejectedValueOnce(new BrowserHostError(code, 'private backend details'))
      await expect(invoke(discover, event, request)).resolves.toEqual(response)
    }
    for (const invalid of [
      { ...page, tabId: '1' },
      { ...page, origin: 'https://example.test/?secret' },
      { ...page, url: 'https://example.test' },
      { ...page, browser: { ...browser, source: 'firefox' } },
      { ...page, browser: { ...browser, ephemeral: true } },
    ]) {
      runtime.discoverForUser.mockResolvedValueOnce([invalid])
      await expect(invoke(discover, event, request)).rejects.toThrow('BROWSER_REFERENCE_UNAVAILABLE')
    }
    await expect(invoke(check, event, { conversationId: 'task', referenceIds: [] })).rejects.toThrow()
    await expect(invoke(check, event, { conversationId: 'task', referenceIds: ['page-1'] })).resolves.toBe(true)
    await expect(invoke(check, event, { conversationId: 'task', referenceIds: ['page-1', 'expired'] })).resolves.toBe(false)
    await expect(invoke(check, event, { conversationId: 'other', referenceIds: ['page-1'] })).resolves.toBe(false)
    await expect(invoke(discard, event, { referenceIds: ['page-1'] })).rejects.toThrow()
    await invoke(discard, event, { conversationId: 'task', referenceIds: ['page-1'] })
    expect(runtime.discardReferences.mock.calls).toEqual([['task', ['page-1']]])
    await expect(invoke(revoke, event, '*')).rejects.toThrow()
    await invoke(revoke, event, 'chromium')
    expect(runtime.revokeSource.mock.calls).toEqual([['chromium']])
  })

  it('accepts only explicit browser site targets from the trusted frame', async () => {
    const { event, webContents } = fixture({})
    const clear = DESKTOP_IPC_CHANNELS.browserClearSiteData
    const list = DESKTOP_IPC_CHANNELS.browserListSiteData
    const target = { kind: 'origin', origin: 'https://site.test:8443' }
    await expect(invoke(clear, event, target)).resolves.toEqual({ ok: true })
    await expect(invoke(list, event, { kind: 'all' })).resolves.toEqual([])
    for (const origin of ['', 'file://', 'about:blank', 'https://*.test', 'https://user@site.test', 'https://site.test/path', 'https://site.test/?private=1'])
      await expect(invoke(clear, event, { ...target, origin })).rejects.toThrow()
    for (const host of ['', '.site.test', '*.site.test', 'site.test:80', 'site.test/path', 'https://site.test'])
      await expect(invoke(clear, event, { kind: 'domainCookies', host })).rejects.toThrow()
    await expect(invoke(clear, event, { ...target, cache: true })).rejects.toThrow()
    await expect(invoke(list, event, { kind: 'all', profileId: 'incognito' })).rejects.toThrow()
    await expect(invoke(list, { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent, { kind: 'all' })).rejects.toThrow('Untrusted Desktop IPC sender')
  })

  it('rejects unsafe URLs, malformed commands and untrusted senders before host side effects', async () => {
    const host = {
      close: vi.fn(),
      navigate: vi.fn(),
      pickElement: vi.fn(),
      reload: vi.fn(),
    }
    const { webContents, event } = fixture(host)
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserNavigate, event, { sessionId, url: 'javascript:alert(1)' })).rejects.toThrow()
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserNavigate, event, { sessionId, url: 'file:///page.html' })).rejects.toThrow()
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserReload, event, { sessionId, extra: true })).rejects.toThrow()
    const input = { sessionId, requestId: '00000000-0000-4000-8000-000000000001' }
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserPickElement, event, { ...input, script: 'alert(1)' })).rejects.toThrow()
    const untrusted = { sender: {}, senderFrame: {} } as unknown as IpcMainInvokeEvent
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserClose, untrusted, { sessionId })).rejects.toThrow('Untrusted Desktop IPC sender')
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserPickElement, { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent, input)).rejects.toThrow('Untrusted Desktop IPC sender')
    expect(host.navigate).not.toHaveBeenCalled()
    expect(host.close).not.toHaveBeenCalled()
    expect(host.reload).not.toHaveBeenCalled()
    expect(host.pickElement).not.toHaveBeenCalled()
  })

  it('only returns a saved password while the requesting workbench frame retains focus', async () => {
    const id = '00000000-0000-4000-8000-000000000001'
    const account = { id, origin: 'https://example.test', username: 'fixture', password: 'synthetic-only' }
    const data = { version: 1, enabled: true, accounts: [account] }
    const read = vi.fn(async () => data)
    const passwords = new BrowserPasswords({
      read,
      async write() { throw new Error('Read only') },
    })
    const { event, webContents } = fixture({}, undefined, undefined, undefined, passwords)
    const reveal = () => invoke(DESKTOP_IPC_CHANNELS.browserPasswords, event, { action: 'reveal', id })
    expect(await reveal()).toEqual({ result: 'ok', password: account.password })
    read.mockImplementationOnce(async () => {
      webContents.focusedFrame = {}
      return data
    })
    expect(await reveal()).toEqual({ result: 'expired' })
    webContents.focusedFrame = webContents.mainFrame
    webContents.isFocused = () => false
    expect(await reveal()).toEqual({ result: 'expired' })
  })

  it('accepts private manual input without a password vault, but never account access or untrusted frames', async () => {
    const requestId = '00000000-0000-4000-8000-000000000001'
    const { event, webContents } = fixture({
      respondToPassword: async (session: string, id: string, reply: { kind: string, code: string }) => session === sessionId && id === requestId && reply.kind === 'otp' && reply.code === '004812',
    })
    const channel = DESKTOP_IPC_CHANNELS.browserPasswords
    const response = { action: 'respond', reply: { sessionId, requestId, choice: 'input', reply: { kind: 'otp', code: '004812' } } }
    await expect(invoke(channel, event, response)).resolves.toBe('ok')
    await expect(invoke(channel, event, { action: 'respond', reply: { sessionId, requestId, choice: 'use', id: requestId } })).rejects.toThrow('BROWSER_PASSWORD_UNAVAILABLE')
    await expect(invoke(channel, { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent, response)).rejects.toThrow('Untrusted Desktop IPC sender')
  })

  it('allows only the trusted workbench frame to move an identified browser page', async () => {
    const moves: unknown[] = []
    const presentation = {
      acquirePresentation: () => '',
      present: async () => null,
      getDetachedSessions: () => [sessionId],
      getContextWindow: () => null,
      movePresentation: (_window: BrowserWindow, input: unknown) => { moves.push(input) },
    }
    const { event, webContents } = fixture({ getState: () => state }, undefined, undefined, presentation)
    const input = { sessionId, pageId: state.pageId, destination: 'window' }
    const channel = DESKTOP_IPC_CHANNELS.browserMovePresentation
    const subframe = { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent
    await expect(invoke(channel, subframe, input)).rejects.toThrow('Untrusted Desktop IPC sender')
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserListDetachedSessions, subframe, undefined)).rejects.toThrow('Untrusted Desktop IPC sender')
    await expect(invoke(channel, event, { ...input, destination: 'arbitrary' })).rejects.toThrow()
    await expect(invoke(channel, event, { ...input, pageId: undefined })).rejects.toThrow()
    await expect(invoke(channel, event, { ...input, url: 'https://example.com/' })).rejects.toThrow()
    await invoke(channel, event, input)
    expect(moves).toEqual([input])
    expect(await invoke(DESKTOP_IPC_CHANNELS.browserListDetachedSessions, event, undefined)).toEqual([sessionId])
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserSetZoomFactor, event, { sessionId, zoomFactor: 1.1 })).rejects.toThrow('BROWSER_PRESENTATION_DETACHED')
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserNavigate, event, { sessionId, url: 'https://example.com/next' })).rejects.toThrow('BROWSER_PRESENTATION_DETACHED')
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserSetProfileMode, event, { sessionId, profileMode: 'incognito' })).rejects.toThrow('BROWSER_PRESENTATION_DETACHED')
  })

  it('propagates an asynchronous retry failure through the reload request', async () => {
    const { event } = fixture({
      getState: () => state,
      reload: async () => {
        await Promise.resolve()
        throw new Error('Navigation preparation failed')
      },
    })
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserReload, event, { sessionId }))
      .rejects
      .toThrow('Navigation preparation failed')
  })

  it('binds only a webview guest owned by the trusted renderer and requested session', async () => {
    const attachGuest = vi.fn()
    const partition = `buddy-browser:${sessionId}`
    const expectedSession = {}
    const { webContents, event } = fixture({ attachGuest, getGuestDescriptor: (id: string) => id === sessionId ? { partition, sessionId } : null })
    const guest = { getType: () => 'webview', hostWebContents: webContents, session: expectedSession }
    electron.fromId.mockReturnValue(guest)
    electron.fromPartition.mockImplementation((requested: string) => requested === partition ? expectedSession : {})
    await invoke(DESKTOP_IPC_CHANNELS.browserAttachGuest, event, { sessionId, webContentsId: 42 })
    expect(attachGuest).toHaveBeenCalledExactlyOnceWith(sessionId, guest)

    electron.fromId.mockReturnValueOnce({ ...guest, hostWebContents: { mainFrame: {} } })
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserAttachGuest, event, { sessionId, webContentsId: 43 })).rejects.toThrow('Browser guest does not belong to the Desktop renderer')
    electron.fromId.mockReturnValueOnce({ ...guest, session: {} })
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserAttachGuest, event, { sessionId, webContentsId: 44 })).rejects.toThrow('Browser guest does not belong to the requested session')
    expect(attachGuest).toHaveBeenCalledOnce()
  })

  it('lets the trusted toolbar zoom and reset a working page without taking control', async () => {
    const working = { ...state, controller: 'agent', workState: 'working', controlEpoch: 4, visible: true }
    const takeControl = vi.fn(() => {
      working.controller = 'human'
    })
    const setZoomFactor = vi.fn(async (_id: string, factor: number | null) => ({ ...working, zoomFactor: factor ?? 1 }))
    const { event, webContents } = fixture({ setZoomFactor, takeControl })
    const channel = DESKTOP_IPC_CHANNELS.browserSetZoomFactor
    const subframe = { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent
    await expect(invoke(channel, subframe, { sessionId, zoomFactor: 1.25 })).rejects.toThrow('Untrusted Desktop IPC sender')
    await expect(invoke(channel, event, { sessionId, zoomFactor: 4 })).rejects.toThrow()
    expect(setZoomFactor).not.toHaveBeenCalled()
    for (const zoomFactor of [1.25, null]) {
      await expect(invoke(channel, event, { sessionId, zoomFactor })).resolves.toMatchObject({
        sessionId,
        controller: 'agent',
        workState: 'working',
        controlEpoch: 4,
        zoomFactor: zoomFactor ?? 1,
      })
    }
    expect(takeControl).not.toHaveBeenCalled()
  })

  it('takes human control before a renderer navigation command', async () => {
    let controller = 'agent'
    const navigationControllers: string[] = []
    const { event } = fixture({
      getState: () => ({ ...state, controller }),
      takeControl: () => { controller = 'human' },
      goBack: () => navigationControllers.push(controller),
    })
    await invoke(DESKTOP_IPC_CHANNELS.browserGoBack, event, { sessionId })
    expect(navigationControllers).toEqual(['human'])
  })

  it('rejects changed, mismatched and task-bound file selections without granting local navigation', async () => {
    const path = resolve('page.html')
    const input = { sessionId, path }
    const channel = DESKTOP_IPC_CHANNELS.browserChooseHtml
    const page = { ...state, conversationId: null, documentVersion: 1 }
    const opened: unknown[] = []
    let task: string | undefined
    const { event } = fixture({
      getState: () => ({ ...page }),
      manualTabTask: () => task,
      openLocalFile: async (_id: string, grant: unknown) => {
        opened.push(grant)
        return page
      },
    })
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await invoke(channel, event, input)).toBeNull()
    electron.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [resolve('other.html')] })
    await expect(invoke(channel, event, input)).rejects.toThrow('BROWSER_PERMISSION_DENIED')
    electron.showOpenDialog.mockImplementationOnce(async () => {
      page.documentVersion++
      return { canceled: false, filePaths: [path] }
    })
    await expect(invoke(channel, event, input)).rejects.toThrow('BROWSER_PERMISSION_DENIED')
    task = 'task'
    electron.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path] })
    await expect(invoke(channel, event, input)).rejects.toThrow('BROWSER_PERMISSION_DENIED')
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserOpenFile, event, { sessionId, target: { conversationId: 'other', path } })).rejects.toThrow('owning conversation')
    expect(opened).toEqual([])
    task = undefined
    await invoke(channel, event, input)
    expect(opened).toMatchObject([{ entryPath: path, entryOnly: true }])
  })

  it('opens a resolved file only in its owning conversation browser', async () => {
    let opened: unknown = null
    const target = { conversationId: 'conversation-1', path: '/workspace/page.html' }
    const entry = { rootPath: '/workspace', entryPath: target.path }
    const { event } = fixture({
      getState: () => state,
      openLocalFile: async (_id: string, value: unknown) => {
        opened = value
        return state
      },
    }, undefined, async (input) => {
      if (input.path !== target.path)
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      return entry
    })
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserOpenFile, event, { sessionId, target: { ...target, conversationId: 'other' } })).rejects.toThrow('owning conversation')
    expect(opened).toBeNull()
    await invoke(DESKTOP_IPC_CHANNELS.browserOpenFile, event, { sessionId, target })
    expect(opened).toEqual(entry)
  })

  it('resolves an artifact using the owning conversation and authorized local resource root', async () => {
    const host = {
      getState: vi.fn().mockReturnValue(state),
      openLocalFile: vi.fn().mockResolvedValue(state),
    }
    const entry = { entryPath: '/buddy/workspace/hello-world.html', rootPath: '/buddy/artifacts' }
    const resolveArtifactEntry = vi.fn().mockResolvedValue(entry)
    const { event } = fixture(host, resolveArtifactEntry)
    await invoke(DESKTOP_IPC_CHANNELS.browserOpenArtifact, event, { artifactId: 'artifact-1', sessionId })
    expect(resolveArtifactEntry).toHaveBeenCalledExactlyOnceWith({ artifactId: 'artifact-1', conversationId: 'conversation-1' })
    expect(host.openLocalFile).toHaveBeenCalledExactlyOnceWith(sessionId, entry)
    host.getState.mockReturnValue({ ...state, conversationId: null })
    await expect(invoke(DESKTOP_IPC_CHANNELS.browserOpenArtifact, event, { artifactId: 'artifact-1', sessionId })).rejects.toThrow('require a conversation browser session')
    expect(host.openLocalFile).toHaveBeenCalledOnce()
  })

  it('supports unified regular download listing, controlled attachment reads, and screenshot image capture without altering file/clipboard capture', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'ipc-download-attachment-'))
    const completedPath = join(dir, 'report.txt')
    await writeFile(completedPath, 'hello attachment')
    try {
      const regularDownload = {
        id: '11111111-1111-4111-8111-111111111111',
        filename: 'report.txt',
        status: 'completed' as const,
        receivedBytes: 16,
        totalBytes: 16,
        sourceOrigin: 'https://example.com',
        conversationId: 'conversation-1',
      }
      const listDownloads = vi.fn(() => [regularDownload])
      const clearDownloads = vi.fn()
      const readDownloadAttachment = vi.fn((id: string) => id === regularDownload.id ? { path: completedPath, filename: 'report.txt' } : null)
      const captureImage = vi.fn(async () => ({ name: 'Example.png', mimeType: 'image/png' as const, bytes: new Uint8Array([1, 2, 3]) }))
      const capture = vi.fn(async () => 'copied' as const)
      const host = {
        getState: () => state,
        listDownloads,
        clearDownloads,
        readDownloadAttachment,
        captureScreenshot: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), title: 'Example' })),
      }
      const webContents = { mainFrame: {} }
      electron.handlers.clear()
      registerBrowserDesktopIpc({
        data: { getSummary: async () => ({ cacheBytes: 0, cookieSiteCount: 0 }), clear: async () => ({ ok: true }), listSiteData: async () => [], clearSiteData: async () => ({ ok: true }) },
        screenshots: { capture, captureImage },
        getHost: () => Object.assign({ takeControl: vi.fn() }, host) as unknown as BrowserHost,
        getWindow: () => ({ webContents, isDestroyed: () => false }) as unknown as BrowserWindow,
        resolveArtifactEntry: async () => { throw new Error('unused') },
        resolveFileEntry: async () => { throw new Error('unused') },
      })
      const event = { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent

      expect(await invoke(DESKTOP_IPC_CHANNELS.browserListDownloads, event, {})).toEqual([regularDownload])
      expect(listDownloads).toHaveBeenCalledWith(undefined)
      await invoke(DESKTOP_IPC_CHANNELS.browserClearDownloads, event, {})
      expect(clearDownloads).toHaveBeenCalledWith(undefined)

      const attachment = await invoke(DESKTOP_IPC_CHANNELS.browserReadDownloadAttachment, event, { id: regularDownload.id })
      expect(attachment).toMatchObject({ name: 'report.txt', mimeType: 'text/plain' })
      expect(Array.from((attachment as { bytes: Uint8Array }).bytes)).toEqual(Array.from(new TextEncoder().encode('hello attachment')))

      await expect(invoke(DESKTOP_IPC_CHANNELS.browserReadDownloadAttachment, event, { id: '22222222-2222-4222-8222-222222222222' })).rejects.toThrow('BROWSER_DOWNLOAD_UNAVAILABLE')

      expect(await invoke(DESKTOP_IPC_CHANNELS.browserCaptureScreenshot, event, { sessionId, destination: 'clipboard' })).toBe('copied')
      expect(await invoke(DESKTOP_IPC_CHANNELS.browserCaptureScreenshotImage, event, { sessionId })).toEqual({
        name: 'Example.png',
        mimeType: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
      })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

async function invoke(channel: string, event: IpcMainInvokeEvent, input: unknown): Promise<unknown> {
  const handler = electron.handlers.get(channel)
  if (!handler)
    throw new Error(`Desktop IPC handler was not registered: ${channel}`)
  return handler(event, input)
}
