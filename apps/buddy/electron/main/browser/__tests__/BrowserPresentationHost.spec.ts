import type { DesktopBrowserState } from '../../../../shared/browser/browserDesktopApi'
import process from 'node:process'
import { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { BrowserPresentationHost } from '../BrowserPresentationHost'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class View {
    children: View[] = []
    visible = true
    getVisible() { return this.visible }
    setVisible(visible: boolean) { this.visible = visible }
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    addChildView(view: View) {
      this.removeChildView(view)
      this.children.push(view)
    }

    removeChildView(view: View) { this.children = this.children.filter(child => child !== view) }
    setBounds(bounds: typeof this.bounds) { this.bounds = bounds }
    getBounds() { return this.bounds }
  }
  class Contents extends EventEmitter {
    destroyed = false
    isDestroyed() { return this.destroyed }
    isFocused() {
      if (this.destroyed)
        throw new Error('Object has been destroyed')
      return false
    }

    focus() {}
    backgroundThrottling = false
    getBackgroundThrottling() { return this.backgroundThrottling }
    setBackgroundThrottling(allowed: boolean) { this.backgroundThrottling = allowed }
    setWindowOpenHandler() {}
    getZoomFactor() { return 1.25 }
    capturePage() { return Promise.resolve({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,c2NyZWVuc2hvdA==' }) }
    close() {
      this.destroyed = true
      this.emit('destroyed')
    }
  }
  class Window extends EventEmitter {
    static all: Window[] = []
    static getAllWindows() { return Window.all.filter(window => !window.isDestroyed()) }
    constructor() {
      super()
      Window.all.push(this)
    }

    title = ''
    getTitle() { return this.title }
    setTitle(title: string) { this.title = title }
    setMenu() {}
    minimized = false
    visible = false
    isMinimized() { return this.minimized }
    isVisible() { return this.visible }
    minimize() {
      this.minimized = true
      this.emit('minimize')
    }

    restore() {
      this.minimized = false
      this.emit('restore')
    }

    hide() {
      this.visible = false
      this.emit('hide')
    }

    show() {
      this.visible = true
      this.emit('show')
    }

    focus() { this.emit('focus') }
    close() { this.emit('close', { preventDefault() {} }) }
    readonly contentView = new View()
    readonly webContents = new Contents()
    destroyed = false
    isDestroyed() { return this.destroyed }
    getContentBounds() { return { x: 0, y: 0, width: 1000, height: 800 } }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
  }
  return { app: { commandLine: { getSwitchValue: () => 'wayland' } }, BrowserWindow: Window, Menu: { buildFromTemplate: () => ({ popup() {} }) }, View, WebContentsView: class extends View {
    private readonly contents = new Contents()
    get webContents() { return this.contents.isDestroyed() ? undefined : this.contents }
  } }
})

function input(presentationId: string) {
  return { presentationId, sessionId: 'session', pageId: 'page', visible: true, bounds: { x: 10, y: 20, width: 400, height: 300 }, clip: { x: 20, y: 30, width: 300, height: 200 } }
}

function state(sessionId: string): DesktopBrowserState {
  return { sessionId, pageId: `page-${sessionId}`, url: 'https://example.test/document?key=private', title: 'private', security: { kind: 'secure', origin: 'https://example.test' }, controller: 'human', conversationId: null, controlEpoch: 0, profileMode: 'default', canGoBack: false, canGoForward: false, zoomFactor: 1, visible: true, status: 'ready', error: null }
}

function fixture() {
  const changed = vi.fn()
  const surface = vi.fn()
  const navigate = vi.fn()
  const groups = new Map<string, BrowserWindow>()
  const closePage = vi.fn<(sessionId: string, pageId: string) => void>()
  const host = new BrowserPresentationHost(surface, { resolveContextWindow: (_owner, name) => groups.get(name) ?? null, language: () => 'en-US', locationsChanged: changed, navigate, closePage })
  const main = new BrowserWindow()
  host.bindWindow(main)
  const token = host.acquire(main)
  const create = (sessionId: string) => host.createPage({ sessionId, partition: 'persist:isolated-fixture' })
  const detach = (state: DesktopBrowserState) => {
    const before = new Set(BrowserWindow.getAllWindows())
    host.move(main, state, 'window')
    const created = BrowserWindow.getAllWindows().filter(window => !before.has(window))
    expect(created).toHaveLength(1)
    return created[0]!
  }
  return { changed, closePage, create, detach, groups, host, main, navigate, surface, token }
}

describe('browser presentation ownership', () => {
  it.runIf(process.platform === 'linux')('parks Wayland agent pages in a hidden zero-area clip across presentation and window changes', async () => {
    const { host, main, token } = fixture()
    const owner = { runId: 'test', buddyId: 'fixture', tabId: 't000000000001', turn: { branchId: 'branch', generation: 1 } }
    const page = host.createPage({ sessionId: 'session', partition: 'persist:isolated-fixture', owner })
    const [clip] = main.contentView.children
    const expectParked = () => {
      expect(clip!.getVisible()).toBe(false)
      expect(clip!.getBounds()).toMatchObject({ width: 0, height: 0 })
      expect(clip!.children[0]).toMatchObject({ webContents: page })
      const shortcuts: string[] = []
      host.pageShortcut('session', 'find', () => shortcuts.push('find'))
      expect(shortcuts).toEqual([])
    }
    expectParked()
    expect(clip!.children[0]!.getBounds()).toMatchObject({ width: 1280, height: 800 })
    await host.present(main, input(token))
    expect(clip!.getVisible()).toBe(true)
    expect(clip!.getBounds()).toMatchObject({ width: 375, height: 250 })
    host.hide('session')
    expectParked()
    expect(clip!.children[0]!.getBounds()).toMatchObject({ width: 500, height: 375 })
    host.detachWindow()
    expect(main.contentView.children).toEqual([])
    const next = new BrowserWindow()
    host.bindWindow(next)
    expect(next.contentView.children).toEqual([clip])
    expectParked()
    host.dispose()
    expect(page.isDestroyed()).toBe(true)
  })

  it.runIf(process.platform === 'linux')('resumes only unthrottled Wayland guests parked on the remapped main window', async () => {
    const { host, main, token, create } = fixture()
    const owner = { runId: 'test', buddyId: 'fixture', tabId: 't000000000001', turn: { branchId: 'branch', generation: 1 } }
    const page = host.createPage({ sessionId: 'session', partition: 'persist:isolated-fixture', owner })
    const parked = main.contentView.children[0]!
    const policy = vi.spyOn(page, 'setBackgroundThrottling')
    const other = vi.spyOn(create('other'), 'setBackgroundThrottling')
    main.restore()
    expect(policy).not.toHaveBeenCalled()
    main.show()
    expect(policy.mock.calls).toEqual([[false]])
    expect(parked.getVisible()).toBe(false)
    expect(parked.getBounds()).toMatchObject({ width: 0, height: 0 })
    main.minimize()
    main.restore()
    expect(policy.mock.calls).toEqual([[false], [false]])
    page.setBackgroundThrottling(true)
    policy.mockClear()
    main.hide()
    main.show()
    expect(page.getBackgroundThrottling()).toBe(true)
    expect(policy).not.toHaveBeenCalled()
    page.setBackgroundThrottling(false)
    policy.mockClear()
    await host.present(main, input(token))
    main.hide()
    main.show()
    expect(parked.getVisible()).toBe(true)
    host.detachWindow()
    main.hide()
    main.show()
    expect(policy).not.toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
    host.dispose()
  })

  it('reparents to registered context windows only, uses their viewport, and rejects stale layouts', async () => {
    const { create, groups, host, main, surface, token } = fixture()
    const first = create('first')
    const second = create('second')
    const a = new BrowserWindow()
    const b = new BrowserWindow()
    a.show()
    b.show()
    groups.set('groupA', a)
    groups.set('groupB', b)
    vi.spyOn(a.webContents, 'getZoomFactor').mockReturnValue(2)
    vi.spyOn(a, 'getContentBounds').mockReturnValue({ x: 720, y: 700, width: 250, height: 200 })
    const inputA = { ...input(token), sessionId: 'first', revision: 1 }
    const inputB = { ...input(token), sessionId: 'second', nativeName: 'groupB', revision: 1 }
    await host.present(main, inputA)
    const clip = main.contentView.children[0]!
    expect(() => host.present(a, inputB)).toThrow('BROWSER_PRESENTATION_EXPIRED')
    expect(() => host.present(main, { ...inputA, nativeName: 'unknown' })).toThrow('BROWSER_PRESENTATION_UNAVAILABLE')
    await host.present(main, { ...inputA, revision: 2, nativeName: 'groupA' })
    await host.present(main, inputB)
    expect(main.contentView.children).toEqual([])
    expect(a.contentView.children).toEqual([clip])
    expect(clip.getBounds()).toEqual({ x: 40, y: 60, width: 210, height: 140 })
    expect(clip.children[0]!.getBounds()).toEqual({ x: -20, y: -20, width: 800, height: 600 })
    const other = b.contentView.children[0]!
    expect(() => host.present(main, { ...inputA, visible: false, occluded: true })).toThrow('BROWSER_PRESENTATION_EXPIRED')
    expect(() => host.move(main, state('first'), 'window')).toThrow('BROWSER_PRESENTATION_UNAVAILABLE')
    expect(host.getDetachedSessions()).toEqual([])
    expect(a.contentView.children).toEqual([clip])
    const contextInput = { ...inputA, nativeName: 'groupA', revision: 3 }
    await host.present(main, { ...contextInput, visible: false, occluded: true })
    expect(a.contentView.children).toEqual([clip])
    expect(clip.getVisible()).toBe(false)
    expect(host.getContextWindow('first')).toBe(a)
    expect(surface).toHaveBeenLastCalledWith('first', true)
    a.minimize()
    expect(surface).toHaveBeenLastCalledWith('first', false)
    host.updateState({ ...state('first'), visible: false })
    expect(host.getContextWindow('first')).toBe(a)
    a.restore()
    expect(surface).toHaveBeenLastCalledWith('first', true)
    await host.present(main, { ...inputA, revision: 4 })
    expect(a.contentView.children).toEqual([])
    expect(main.contentView.children).toEqual([clip])
    expect(clip.getVisible()).toBe(true)
    expect(b.contentView.children).toEqual([other])
    expect(() => host.present(main, contextInput)).toThrow('BROWSER_PRESENTATION_EXPIRED')
    b.destroy()
    expect(host.getContextWindow('second')).toBeNull()
    expect(surface).toHaveBeenLastCalledWith('second', false)
    expect(second.isDestroyed()).toBe(false)
    expect(first.isDestroyed()).toBe(false)
    host.dispose()
  })

  it('moves two existing pages independently, ignores stale main messages, and returns the same clip on explicit return', async () => {
    const { changed, create, detach, host, main, navigate, surface, token } = fixture()
    const first = create('first')
    const second = create('second')
    const a = state('first')
    const b = state('second')
    const firstInput = { ...input(token), sessionId: a.sessionId, pageId: a.pageId }
    await host.present(main, firstInput)
    const clip = main.contentView.children[0]!
    const preview = host.present(main, { ...firstInput, previewOnly: true })
    const winA = detach(a)
    const winB = detach(b)
    expect(await preview).toBeNull()
    expect(winA.contentView.children).toEqual([clip])
    expect(clip.getBounds()).toEqual({ x: 0, y: 0, width: 1000, height: 800 })
    expect(clip.children[0]!.getBounds()).toEqual(clip.getBounds())
    expect(winA.getTitle()).toBe('Lexora — https://example.test')
    expect(winB.contentView.children).toHaveLength(1)
    expect(main.contentView.children).toHaveLength(0)
    const windowCount = BrowserWindow.getAllWindows().length
    host.move(main, a, 'focus')
    host.move(main, a, 'window')
    expect(BrowserWindow.getAllWindows()).toHaveLength(windowCount)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(host.getDetachedSessions()).toEqual(['first', 'second'])
    surface.mockClear()
    await host.present(main, { ...firstInput, visible: false, occluded: true })
    await expect(host.present(main, { ...firstInput, previewOnly: true })).resolves.toBeNull()
    expect(() => host.present(main, firstInput)).toThrow('BROWSER_PRESENTATION_UNAVAILABLE')
    host.hide(a.sessionId)
    main.webContents.emit('did-start-navigation', {}, 'lexora-app://desktop', false, true)
    expect(() => host.present(main, firstInput)).toThrow('BROWSER_PRESENTATION_EXPIRED')
    const next = host.acquire(main)
    expect(surface).not.toHaveBeenCalled()
    expect(winA.contentView.children).toEqual([clip])
    const navigation = { preventDefault: vi.fn() }
    winA.webContents.emit('will-frame-navigate', navigation)
    expect(navigation.preventDefault).toHaveBeenCalledOnce()
    winA.emit('app-command', { preventDefault() {} }, 'browser-backward')
    expect(navigate).toHaveBeenCalledWith(a.sessionId, a.pageId, 'back')
    host.move(main, a, 'main')
    expect(winA.isDestroyed()).toBe(true)
    expect(first.isDestroyed()).toBe(false)
    expect(second.isDestroyed()).toBe(false)
    expect(host.getDetachedSessions()).toEqual(['second'])
    expect(main.contentView.children).toHaveLength(0)
    await host.present(main, { ...firstInput, presentationId: next })
    expect(main.contentView.children).toEqual([clip])
    expect(winB.contentView.children).toHaveLength(1)
    host.move(main, b, 'main')
    expect(winB.isDestroyed()).toBe(true)
    expect(changed).toHaveBeenCalledTimes(4)
    host.dispose()
  })

  it('reports native visibility independently of ownership or focus, including overlapping hide and minimize', () => {
    const { changed, closePage, create, detach, host, surface } = fixture()
    create('first')
    create('second')
    const first = detach(state('first'))
    const second = detach(state('second'))
    const clip = first.contentView.children[0]!
    const focus = vi.fn()
    first.on('focus', focus)
    second.on('focus', focus)
    expect(surface.mock.calls).toEqual([['first', true], ['second', true]])
    surface.mockClear()
    first.minimize()
    first.hide()
    first.restore()
    host.updateState({ ...state('first'), visible: false })
    expect(surface.mock.calls).toEqual([['first', false]])
    first.show()
    first.hide()
    first.minimize()
    first.show()
    first.restore()
    expect(surface.mock.calls).toEqual([['first', false], ['first', true], ['first', false], ['first', true]])
    expect(host.getDetachedSessions()).toEqual(['first', 'second'])
    expect(first.contentView.children).toEqual([clip])
    expect(second.contentView.children).toHaveLength(1)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(focus).not.toHaveBeenCalled()
    closePage.mockImplementation(session => host.sessionClosed(session))
    first.close()
    expect(closePage.mock.calls).toEqual([['first', 'page-first']])
    expect(first.isDestroyed()).toBe(true)
    expect(host.getDetachedSessions()).toEqual(['second'])
    surface.mockClear()
    first.emit('show')
    first.emit('hide')
    expect(surface).not.toHaveBeenCalled()
    host.dispose()
  })

  it('refuses unsafe pages before opening and releases the shell synchronously on agent control or a page replacement', () => {
    const { create, detach, host, main, surface } = fixture()
    const a = state('page')
    const guest = create(a.sessionId)
    const unsafe: Partial<DesktopBrowserState>[] = [{ controller: 'agent' }, { profileMode: 'incognito' }, { url: 'file:///private' }, { status: 'error' }, { security: { kind: 'certificate-error', origin: 'https://example.test' } }]
    const count = BrowserWindow.getAllWindows().length
    for (const patch of [...unsafe, { status: 'loading' as const }])
      expect(() => host.move(main, { ...a, ...patch }, 'window')).toThrow('BROWSER_PRESENTATION_UNAVAILABLE')
    expect(BrowserWindow.getAllWindows()).toHaveLength(count)
    for (const patch of [...unsafe, { pageId: 'replacement' }]) {
      const window = detach(a)
      host.updateState({ ...a, status: 'loading' })
      expect(host.isDetached(a.sessionId)).toBe(true)
      host.updateState({ ...a, ...patch })
      expect(surface).toHaveBeenLastCalledWith(a.sessionId, false)
      expect(window.isDestroyed()).toBe(true)
      expect(host.getDetachedSessions()).toEqual([])
      expect(guest.isDestroyed()).toBe(false)
    }
    host.dispose()
  })

  it('cleans up on destroyed pages, renderer exits, explicit session close, forced window destruction and shutdown', () => {
    const { closePage, create, detach, host, main, surface } = fixture()
    const a = state('page')
    const guest = create(a.sessionId)
    let window = detach(a)
    window.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(window.isDestroyed()).toBe(true)
    expect(guest.isDestroyed()).toBe(false)
    window = detach(a)
    window.destroy()
    expect(host.getDetachedSessions()).toEqual([])
    window = detach(a)
    main.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(window.isDestroyed()).toBe(true)
    expect(guest.isDestroyed()).toBe(false)
    window = detach(a)
    host.sessionClosed(a.sessionId)
    expect(window.isDestroyed()).toBe(true)
    guest.close()
    const replacement = create(a.sessionId)
    window = detach({ ...a, pageId: 'next' })
    replacement.close()
    expect(window.isDestroyed()).toBe(true)
    expect(surface).toHaveBeenLastCalledWith(a.sessionId, false)
    const survivor = create(a.sessionId)
    window = detach(a)
    main.destroy()
    expect(window.isDestroyed()).toBe(true)
    expect(survivor.isDestroyed()).toBe(false)
    const next = new BrowserWindow()
    host.bindWindow(next)
    const existing = BrowserWindow.getAllWindows()
    host.move(next, a, 'window')
    const activeWindow = BrowserWindow.getAllWindows().find(window => !existing.includes(window))!
    expect(activeWindow.isDestroyed()).toBe(false)
    host.dispose()
    expect(activeWindow.isDestroyed()).toBe(true)
    expect(survivor.isDestroyed()).toBe(true)
    expect(host.getDetachedSessions()).toEqual([])
    expect(closePage).not.toHaveBeenCalled()
  })

  it('can close a displayed tab after Electron clears the view guest and reuse the session without a stale clip', async () => {
    const host = new BrowserPresentationHost(() => {})
    const descriptor = { sessionId: 'session', partition: 'persist:isolated-fixture' }
    const page = host.createPage(descriptor)
    const window = new BrowserWindow()
    host.bindWindow(window)
    const token = host.acquire(window)
    await host.present(window, input(token))
    page.close()
    expect(window.contentView.children).toHaveLength(0)
    expect(() => host.present(window, input(token))).toThrow('BROWSER_PAGE_FAILED')
    const replacement = host.createPage(descriptor)
    await host.present(window, input(token))
    expect(window.contentView.children).toHaveLength(1)
    host.dispose()
    expect(replacement.isDestroyed()).toBe(true)
  })

  it('preserves the page through window close and rejects the old display token in a new window', async () => {
    const host = new BrowserPresentationHost(() => {})
    const page = host.createPage({ sessionId: 'session', partition: 'persist:isolated-fixture' })
    const first = new BrowserWindow()
    host.bindWindow(first)
    const token = host.acquire(first)
    await host.present(first, input(token))
    expect(first.contentView.children).toHaveLength(1)
    first.destroy()
    expect(page.isDestroyed()).toBe(false)
    const second = new BrowserWindow()
    host.bindWindow(second)
    expect(() => host.present(second, input(token))).toThrow('BROWSER_PRESENTATION_EXPIRED')
    await host.present(second, input(host.acquire(second)))
    expect(second.contentView.children).toHaveLength(1)
    expect(page.isDestroyed()).toBe(false)
    host.dispose()
    expect(page.isDestroyed()).toBe(true)
  })

  it('revokes renderer generations without closing pages and preserves clipped viewport geometry', async () => {
    const host = new BrowserPresentationHost(() => {})
    const page = host.createPage({ sessionId: 'session', partition: 'persist:isolated-fixture' })
    const window = new BrowserWindow()
    host.bindWindow(window)
    const token = host.acquire(window)
    await host.present(window, input(token))
    const clip = window.contentView.children[0]!
    expect(clip.getBounds()).toEqual({ x: 25, y: 38, width: 375, height: 250 })
    expect(clip.children[0]!.getBounds()).toEqual({ x: -12, y: -13, width: 500, height: 375 })
    window.webContents.emit('did-start-navigation', {}, 'lexora-app://desktop/index.html', false, true)
    expect(window.contentView.children).toHaveLength(0)
    expect(page.isDestroyed()).toBe(false)
    expect(() => host.present(window, input(token))).toThrow('BROWSER_PRESENTATION_EXPIRED')
    const next = host.acquire(window)
    await host.present(window, input(next))
    const hide = { ...input(next), visible: false }
    expect(await host.present(window, { ...hide, previewOnly: true })).toMatch(/^data:image\/png/)
    expect(window.contentView.children).toEqual([clip])
    await host.present(window, hide)
    expect(window.contentView.children).toHaveLength(0)
    expect(page.isDestroyed()).toBe(false)
    host.dispose()
  })

  it('keeps the page attached but non-interactive under a modal and parks it only on tab hide', async () => {
    const surfaceChanges: Array<[string, boolean]> = []
    const host = new BrowserPresentationHost((sessionId, visible) => surfaceChanges.push([sessionId, visible]))
    const page = host.createPage({ sessionId: 'session', partition: 'persist:isolated-fixture' })
    const window = new BrowserWindow()
    host.bindWindow(window)
    const token = host.acquire(window)
    surfaceChanges.length = 0
    await host.present(window, input(token))
    expect(window.contentView.children).toHaveLength(1)
    expect(surfaceChanges).toEqual([['session', true]])
    const occluded = { ...input(token), visible: false, occluded: true }
    expect(await host.present(window, { ...occluded, previewOnly: true })).toMatch(/^data:image\/png/)
    expect(window.contentView.children).toHaveLength(1)
    const clip = window.contentView.children[0]!
    const shortcuts: string[] = []
    const find = () => host.pageShortcut('session', 'find', () => shortcuts.push('find'))
    await host.present(window, occluded)
    expect(window.contentView.children[0]).toBe(clip)
    expect(clip.getVisible()).toBe(false)
    find()
    expect(shortcuts).toEqual([])
    expect(surfaceChanges).toEqual([['session', true], ['session', true]])
    await host.present(window, input(token))
    expect(window.contentView.children[0]).toBe(clip)
    expect(clip.getVisible()).toBe(true)
    find()
    expect(shortcuts).toEqual(['find'])
    await host.present(window, occluded)
    await host.present(window, { ...input(token), visible: false })
    expect(window.contentView.children).toHaveLength(0)
    expect(surfaceChanges.at(-1)).toEqual(['session', false])
    expect(page.isDestroyed()).toBe(false)
    host.dispose()
  })
})
