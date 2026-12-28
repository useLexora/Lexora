import type { BrowserPage } from '../BrowserPageSession'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserDialogSchema } from '../../../../shared/browser/browserDialog'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserPageDialogs } from '../BrowserPageDialogs'

const previousVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron')
const fixtureUrl = 'https://example.test/page?credential=fixture#private'
function noop() {}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(process.versions, 'electron', { configurable: true, value: '44.9.3' })
})

afterEach(() => {
  if (previousVersion)
    Object.defineProperty(process.versions, 'electron', previousVersion)
  else
    Reflect.deleteProperty(process.versions, 'electron')
  vi.useRealTimers()
})

function fixture() {
  const state = { working: true, sensitive: false, url: fixtureUrl }
  const frame = { url: fixtureUrl, detached: false, origin: 'https://example.test' }
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    attach: noop,
    detach: noop,
    async sendCommand() { throw new Error('Unexpected CDP command') },
  })
  const page = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    getURL: () => frame.url,
    isDestroyed: () => false,
    debugger: debug,
  })
  const manual: unknown[] = []
  function original(details: unknown, callback: unknown) {
    manual.push({ details, callback })
  }
  page.on('-run-dialog', original)
  const dialogs = new BrowserPageDialogs(new BrowserDebugger(debug), () => state.working, () => state.sensitive, () => state.url, page as unknown as BrowserPage)
  function event(method: string, params: object = {}, session = '') {
    debug.emit('message', {}, `Page.${method}`, params, session)
  }
  event('frameNavigated', { frame: { id: 'main' } })
  const attributes = { type: 'confirm', frameId: 'main', hasBrowserHandler: true, message: 'Proceed?', url: fixtureUrl }
  const replies: boolean[] = []
  function native(details: object = {}) {
    page.emit('-run-dialog', { frame, dialogType: 'confirm', messageText: 'Proceed?', ...details }, (accepted: boolean) => replies.push(accepted))
  }
  function open(message = 'Proceed?', type = 'confirm') {
    event('javascriptDialogOpening', { ...attributes, message, type, defaultPrompt: 'fixture-secret' })
    native({ dialogType: type, messageText: message })
    return { kind: 'dialog' as const, dialogId: dialogs.pending!.dialogId, accept: true }
  }
  return { state, frame, page, dialogs, event, native, open, attributes, manual, original, replies }
}

describe('native browser dialog ownership', () => {
  it('interrupts a blocked input, restores the page handler and answers only the observed dialog once', async () => {
    const f = fixture()
    const input = Promise.withResolvers<number>()
    const raced = f.dialogs.race(input.promise)
    const action = f.open()
    expect(await raced).toBeUndefined()
    expect(f.page.rawListeners('-run-dialog')).toEqual([f.original])
    expect(browserDialogSchema.parse(f.dialogs.pending)).toEqual({
      type: 'confirm',
      dialogId: action.dialogId,
      message: 'Proceed?',
      expiresAt: Date.now() + 15_000,
    })
    expect(f.manual).toEqual([])
    expect(f.replies).toEqual([])
    await f.dialogs.respond(action, noop, noop)
    expect(f.replies).toEqual([true])
    input.reject(new Error('Late aborted input'))
    const next = f.open('Notice', 'alert')
    await expect(f.dialogs.respond(action, noop, noop)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    await f.dialogs.respond({ ...next, accept: false }, noop, noop)
    expect(f.replies).toEqual([true, false])
    expect(f.dialogs.pending).toBeUndefined()
    expect(await f.dialogs.race(Promise.resolve(3))).toBe(3)
  })

  it('does not take over user, unsupported, different-frame, cross-origin or stale native events', () => {
    const f = fixture()
    for (const extra of [{ type: 'prompt' }, { type: 'beforeunload' }, { frameId: 'child' }, { url: 'https://elsewhere.test/' }, { hasBrowserHandler: false }]) {
      f.event('javascriptDialogOpening', { ...f.attributes, ...extra })
      expect(f.page.rawListeners('-run-dialog')).toEqual([f.original])
    }
    f.event('javascriptDialogOpening', f.attributes, 'nested-session')
    f.native()
    f.state.working = false
    f.event('javascriptDialogOpening', f.attributes)
    f.native()
    f.state.working = true
    for (const different of [{ frame: { ...f.frame } }, { dialogType: 'alert' }, { messageText: 'Different' }]) {
      f.event('javascriptDialogOpening', f.attributes)
      f.native(different)
    }
    f.event('javascriptDialogOpening', f.attributes)
    vi.advanceTimersByTime(110)
    f.native()
    expect(f.manual).toHaveLength(6)
    expect(f.replies).toEqual([])
    expect(f.dialogs.pending).toBeUndefined()
    expect(f.page.rawListeners('-run-dialog')).toEqual([f.original])
  })

  it('preserves nonstandard listeners and leaves a different Electron major alone', () => {
    const f = fixture()
    f.page.on('-run-dialog', noop)
    f.event('javascriptDialogOpening', f.attributes)
    expect(f.page.rawListeners('-run-dialog')).toEqual([f.original, noop])
    f.dialogs.dispose()
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '45.0.0' })
    const other = fixture()
    other.event('javascriptDialogOpening', other.attributes)
    other.native()
    expect(other.manual).toHaveLength(1)
    expect(other.dialogs.pending).toBeUndefined()
  })

  it('keeps protected and credential-bearing messages out of observations and forbids blind acceptance', async () => {
    const f = fixture()
    for (const text of ['API Key: fixture', 'https://example.test/?token=private', 'Code 001234', 'OTP', '密钥', 'ＰＡＳＳＷＯＲＤ', 'aBcD'.repeat(8), '...', 'x'.repeat(241), '']) {
      const action = f.open(text)
      expect(f.dialogs.pending).not.toHaveProperty('message')
      await expect(f.dialogs.respond(action, noop, noop)).rejects.toMatchObject({ code: 'BROWSER_HUMAN_INPUT_REQUIRED' })
      await f.dialogs.respond({ ...action, accept: false }, noop, noop)
    }
    const action = f.open()
    f.state.sensitive = true
    expect(f.dialogs.pending).not.toHaveProperty('message')
    f.state.sensitive = false
    await expect(f.dialogs.respond(action, noop, noop)).rejects.toMatchObject({ code: 'BROWSER_HUMAN_INPUT_REQUIRED' })
    f.dialogs.clear()
    expect(f.replies.every(reply => !reply)).toBe(true)
  })

  it('rechecks ownership and identity immediately before dispatch and does not answer a successor', async () => {
    const f = fixture()
    const action = f.open()
    await expect(f.dialogs.respond(action, () => {
      throw new Error('Control changed')
    }, noop)).rejects.toThrow('Control changed')
    await expect(f.dialogs.respond(action, noop, () => {
      f.event('javascriptDialogClosed')
      f.open('Again?')
    })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(f.dialogs.pending?.message).toBe('Again?')
    expect(f.replies).toEqual([])
    f.page.emit('-cancel-dialogs')
    f.dialogs.clear()
    expect(f.replies).toEqual([])
  })

  it('removes a half-armed interception and releases blocked waits on debugger detachment', async () => {
    const f = fixture()
    const action = f.dialogs.race(new Promise(() => {}))
    f.event('javascriptDialogOpening', f.attributes)
    f.page.debugger.emit('detach', {}, 'target closed')
    await expect(action).rejects.toMatchObject({ code: 'BROWSER_PAGE_FAILED' })
    expect(f.page.rawListeners('-run-dialog')).toEqual([f.original])
    expect(vi.getTimerCount()).toBe(0)
    f.native()
    expect(f.manual).toHaveLength(1)
    expect(f.replies).toEqual([])
  })

  it('dismisses only the held callback on timeout, takeover, origin change, navigation and teardown', async () => {
    const f = fixture()
    f.open()
    vi.advanceTimersByTime(15_000)
    expect(f.dialogs.pending).toBeUndefined()
    const stale = f.open()
    f.state.working = false
    await expect(f.dialogs.respond(stale, noop, noop)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    f.native()
    expect(f.manual).toHaveLength(1)
    f.state.working = true
    const other = f.open()
    f.state.url = 'https://example.test/other'
    await expect(f.dialogs.respond(other, noop, noop)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    f.state.url = fixtureUrl
    f.open()
    f.event('frameNavigated', { frame: { id: 'main' } })
    f.open()
    f.dialogs.dispose()
    f.dialogs.dispose()
    expect(f.replies).toEqual([false, false, false, false, false])
    expect(f.page.rawListeners('-run-dialog')).toEqual([f.original])
    expect(f.page.debugger.listenerCount('message')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
