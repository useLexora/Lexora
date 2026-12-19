import type { WebContents } from 'electron'
import type { BrowserFindInput } from '../../../../shared/browser/browserPageTools'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DETACHED_TOOLBAR_HEIGHT } from '../detachedBrowserToolbar'
import { DetachedBrowserWindow } from '../DetachedBrowserWindow'

const native = vi.hoisted(() => ({
  copy: vi.fn(),
  dialog: vi.fn(async () => ({ response: 0 })),
  documents: [] as string[],
  styles: [] as string[],
  options: {},
  open: undefined as ((input: { url: string }) => { action: string }) | undefined,
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class Window extends EventEmitter {
    constructor(options: object) {
      super()
      native.options = options
    }

    title = ''
    getTitle() { return this.title }
    setTitle(value: string) { this.title = value }
    getContentBounds() { return { width: 500, height: 400 } }
    setMenu() {}
    isDestroyed() { return false }
    isFocused() { return true }
    destroy() {}
    url = ''
    async loadURL(url: string) {
      this.url = url
      native.documents.push(decodeURIComponent(url))
    }

    webContents = Object.assign(new EventEmitter(), {
      getURL: () => this.url,
      setWindowOpenHandler(callback: typeof native.open) { native.open = callback },
      focus() {},
      selectAll() {},
      async insertCSS(css: string) {
        native.styles.push(css)
        return 'key'
      },
      async removeInsertedCSS() {},
    })
  }
  return {
    BrowserWindow: Window,
    Menu: { buildFromTemplate: () => ({}) },
    clipboard: { writeText: native.copy },
    dialog: { showMessageBox: native.dialog },
  }
})

function fixture() {
  const url = 'https://document.test/app?private=example'
  const page = { sessionId: 'session', pageId: 'page', documentVersion: 7 }
  const layout = vi.fn()
  const navigate = vi.fn()
  const returnToMain = vi.fn()
  const requests: BrowserFindInput[] = []
  const shell = new DetachedBrowserWindow({
    ...page,
    url,
    title: 'private-title',
    canGoBack: true,
    canGoForward: true,
    status: 'ready',
    visible: true,
    zoomFactor: 1,
    profileMode: 'default',
    controller: 'human',
    conversationId: null,
    controlEpoch: 1,
    error: null,
    security: { kind: 'secure', origin: new URL(url).origin },
  }, {
    contents: { focus() {} } as WebContents,
    language: () => 'en-US',
    layout,
    navigate,
    returnToMain,
    closePage() {},
    visibilityChanged() {},
    async find(input) {
      requests.push(input)
      return 'text' in input ? { active: 2, matches: 6 } : null
    },
  })
  onTestFinished(() => shell.dispose())
  const contents = shell.window.webContents
  async function submit(url: string) {
    expect(native.open?.({ url })).toEqual({ action: 'deny' })
    await Promise.resolve()
  }
  const event = { preventDefault: vi.fn(), url: 'about:blank?return' }
  contents.emit('will-frame-navigate', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  return { shell, page, url, requests, submit, layout, navigate, returnToMain }
}

describe('detached browser tools', () => {
  it('keeps a script-free isolated toolbar, rejects navigation and new windows, and hands back the existing page', async () => {
    const { shell, url, submit, layout, navigate, returnToMain } = fixture()
    await vi.waitFor(() => expect(layout).toHaveBeenCalledWith({ x: 0, y: DETACHED_TOOLBAR_HEIGHT, width: 500, height: 400 - DETACHED_TOOLBAR_HEIGHT }))
    expect(native.options).toMatchObject({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false } })
    expect(native.documents.at(-1)).toContain('Return to workbench and continue task')
    expect(native.documents.at(-1)).not.toContain('private=')
    expect(shell.window.getTitle()).toBe('Lexora — https://document.test')
    await submit('https://elsewhere.test/')
    expect(returnToMain).not.toHaveBeenCalled()
    await submit('about:blank?back')
    await submit('about:blank?forward')
    shell.shortcut('reload')
    expect(navigate.mock.calls).toEqual([['back'], ['forward'], ['reload']])
    shell.shortcut('address')
    await vi.waitFor(() => expect(native.copy).toHaveBeenCalledWith(url))
    await submit('about:blank?return')
    expect(returnToMain).toHaveBeenCalledOnce()
  })

  it('searches only while open and renders only numeric results in the isolated shell', async () => {
    const { page, shell, submit, requests } = fixture()
    await submit('about:blank?q=ignored')
    expect(requests).toEqual([])
    shell.shortcut('find')
    await vi.waitFor(() => expect(native.documents.at(-1)).toContain('action="about:blank"'))
    await submit('about:blank?q=private+text&direction=next')
    await vi.waitFor(() => expect(native.styles.at(-1)).toContain('2/6'))
    await submit('about:blank?q=private+text&direction=previous')
    shell.shortcut('close-find')
    expect(requests).toEqual([
      { ...page, action: 'open' },
      { ...page, action: 'search', text: 'private text' },
      { ...page, action: 'previous', text: 'private text' },
      { ...page, action: 'close' },
    ])
    expect(native.documents.join('')).not.toContain('private text')
    expect(native.styles.join('')).not.toContain('private text')
  })
})
