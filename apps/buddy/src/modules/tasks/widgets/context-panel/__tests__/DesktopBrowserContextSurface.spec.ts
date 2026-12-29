// @vitest-environment jsdom
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserDownload } from '@buddy-shared/browser/browserDownloads'
import type { SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { BrowserPickResult } from '@buddy-shared/browser/browserSelection'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import type { BrowserDraftAttachmentHost } from '@/shared/ui/selection/browserDraftAttachmentContext'
import { browserQuote } from '@buddy-shared/browser/__tests__/browserSelectionFixture'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { deferred } from '@buddy-tests/deferred'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, provide, shallowRef } from 'vue'
import { createMemoryHistory, createRouter, routerKey } from 'vue-router'
import { useBrowserPresentationLocations } from '@/platform/browser/useBrowserPresentationLocations'
import { useProvideBrowserDraftAttachmentHost } from '@/shared/ui/selection/browserDraftAttachmentContext'
import { WorkbenchSelectionReferences, workbenchSelectionReferencesKey } from '@/shared/ui/selection/workbenchSelectionReferences'
import DesktopBrowserContextSurface from '../DesktopBrowserContextSurface.vue'

function browserState(): DesktopBrowserState {
  return {
    sessionId: 'session',
    pageId: 'page',
    conversationId: null,
    zoomFactor: 1,
    documentVersion: 1,
    canGoBack: false,
    canGoForward: false,
    controlEpoch: 0,
    controller: 'human',
    error: null,
    profileMode: 'default',
    security: { kind: 'secure', origin: 'https://example.com' },
    status: 'ready',
    title: 'Example',
    url: 'https://example.com/',
    visible: true,
  }
}

it('replaces the working page with a window anchor, cancels the old pick, and restores controls without reloading', async () => {
  const state = browserState()
  let detached: string[] = []
  let changed!: () => void
  const pick = deferred<BrowserPickResult>()
  const api = {
    ensureSession: vi.fn(async () => state),
    listDownloads: async () => [],
    onDownloadsChanged: () => () => {},
    pickElement: () => pick.promise,
    cancelElementPick: vi.fn(async () => {}),
    listDetachedSessions: async () => detached,
    onPresentationLocationsChanged(listener: () => void) {
      changed = listener
      return () => {}
    },
    movePresentation: vi.fn<DesktopBrowserApi['movePresentation']>().mockResolvedValue(undefined),
  }
  const write = vi.fn()
  const references = new WorkbenchSelectionReferences({ targets: () => [{
    id: 'task',
    label: 'Task',
    identity: 'draft',
    scope: 'task',
    read: () => createBuddyUserContent(''),
    write,
  }] })
  references.registerProvider('browser', { captureSource: () => ({ identity: 'page', owner: 'task' }) })
  const root = document.createElement('div')
  const button = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
  const app = createApp({ setup() {
    provide(workbenchSelectionReferencesKey, references)
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: 'tab', conversationId: null, browserKey: 'key' },
      guestHost,
      state,
      openLocalFile: async () => false,
      language: 'zh-CN',
      visible: true,
      updateState() {},
      sessionReady() {},
    }) })
  } })
  app.mount(root)
  try {
    await vi.waitFor(() => expect(button('browser-pick-element')?.disabled).toBe(false))
    button('browser-pick-element')!.click()
    detached = ['session']
    changed()
    await vi.waitFor(() => expect(button('browser-detached-anchor')?.textContent).toContain('Example'))
    expect(button('browser-address')).toBeNull()
    expect(button('browser-guest-surface')).toBeNull()
    expect(button('browser-pick-element')).toBeNull()
    expect(api.cancelElementPick).toHaveBeenCalledOnce()
    pick.resolve({ status: 'selected', text: browserQuote.text, source: browserQuote.source, element: browserQuote.element, anchor: { x: 0.5, y: 0.5 } })
    await pick.promise
    expect(write).not.toHaveBeenCalled()
    button('browser-focus-window')!.click()
    await nextTick()
    expect(api.movePresentation).toHaveBeenCalledWith({ sessionId: 'session', pageId: 'page', destination: 'focus' })
    detached = []
    changed()
    await vi.waitFor(() => expect(button('browser-address')).not.toBeNull())
    expect(button('browser-detached-anchor')).toBeNull()
    expect(api.ensureSession).toHaveBeenCalledOnce()
  }
  finally {
    app.unmount()
    references.dispose()
  }
})

function mountSurface(listDownloads: DesktopBrowserApi['listDownloads'] = async () => []) {
  const state = shallowRef(browserState())
  const visible = shallowRef(true)
  const surfaceKey = shallowRef(0)
  const listeners = new Set<() => void>()
  const api = {
    ensureSession: async () => state.value,
    listDetachedSessions: async () => [],
    onPresentationLocationsChanged: () => () => {},
    movePresentation: async () => {},
    listDownloads,
    onDownloadsChanged(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    takeControl: vi.fn<DesktopBrowserApi['takeControl']>(),
    returnToAgent: vi.fn<DesktopBrowserApi['returnToAgent']>(),
    downloadAction: vi.fn<DesktopBrowserApi['downloadAction']>().mockResolvedValue(true),
    respondToPassword: vi.fn<DesktopBrowserApi['respondToPassword']>().mockResolvedValue(true),
    passwords: {
      list: vi.fn<DesktopBrowserApi['passwords']['list']>().mockResolvedValue([]),
      settings: async () => ({ enabled: true }),
      respond: vi.fn<DesktopBrowserApi['passwords']['respond']>().mockResolvedValue('ok'),
    },
  }
  const root = document.body.appendChild(document.createElement('main'))
  const app = createApp({ setup() {
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      key: surfaceKey.value,
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: state.value.sessionId, conversationId: null, browserKey: state.value.sessionId },
      guestHost,
      state: state.value,
      openLocalFile: async () => false,
      language: 'en-US',
      visible: visible.value,
      updateState(next) { state.value = next },
      sessionReady() {},
    }) })
  } })
  app.provide(routerKey, createRouter({ history: createMemoryHistory(), routes: [] }))
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="browser-${id}"]`)
  async function openDownloadHistory() {
    await vi.waitFor(() => expect(button('more')).not.toBeNull())
    expect(button('downloads')).toBeNull()
    button('more')!.click()
    await vi.waitFor(() => expect(button('downloads-menu')).not.toBeNull())
    button('downloads-menu')!.click()
    await nextTick()
  }
  return { state, visible, surfaceKey, listeners, button, openDownloadHistory, ...api }
}

function passwordInput() {
  return document.querySelector<HTMLInputElement>('[data-testid="browser-password-input"]')!
}

it('keeps failed page handoffs retryable and stops showing permission feedback when work resumes', async () => {
  const { button, state, takeControl, returnToAgent } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const working = { ...browserState(), workState: 'working' as const }
  const manual = { ...browserState(), workState: 'user_controlled' as const, controlEpoch: 1 }
  state.value = working
  await nextTick()
  const pending = deferred<DesktopBrowserState>()
  takeControl.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(manual)
  button('take-control')!.click()
  await nextTick()
  expect(button('take-control')!.disabled).toBe(true)
  expect(button('control-announcement')!.textContent).toContain('Taking control')
  pending.reject(new Error('internal detail'))
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('Could not take over'))
  expect(button('take-control')!.disabled).toBe(false)
  button('take-control')!.click()
  await vi.waitFor(() => expect(button('return-control')).not.toBeNull())
  returnToAgent.mockRejectedValueOnce(new Error('internal detail')).mockResolvedValueOnce({ ...browserState(), controlEpoch: 2 })
  button('return-control')!.click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Still in manual mode'))
  expect(document.body.textContent).not.toContain('internal detail')
  expect(document.querySelectorAll('.n-message')).toHaveLength(2)
  expect(button('return-control')!.disabled).toBe(false)
  button('return-control')!.click()
  await vi.waitFor(() => expect(button('agent-control')?.textContent).toContain('Lexora can use this page again'))
  expect(button('return-control')).toBeNull()
  state.value = { ...working, controlEpoch: 3 }
  await nextTick()
  expect(button('take-control')).not.toBeNull()
  state.value = browserState()
  await nextTick()
  expect(button('agent-control')).toBeNull()
})

it('offers saved accounts only in the current secure origin and submits an opaque account choice', async () => {
  const { button, state, passwords } = mountSurface()
  const origin = 'https://example.com'
  const account = { id: 'id-1', username: 'work', origin }
  passwords.list.mockResolvedValue([account])
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'fill', origin } }
  await vi.waitFor(() => expect(button('password-use')?.getAttribute('aria-label')).toContain('work'))
  expect(button('password-use')!.textContent).toContain('Fill in')
  expect(button('password-switch')!.textContent).toContain('Enter password manually')
  expect(button('password-reuse')).toBeNull()
  expect(passwordInput()).toBeNull()
  expect(button('password-submit')).toBeNull()
  expect(passwords.list.mock.calls).toEqual([[origin]])
  button('password-use')!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(passwords.respond.mock.calls).toEqual([[{ sessionId: 'session', requestId: 'fill', choice: 'use', id: 'id-1' }]])
  state.value = { ...state.value, profileMode: 'incognito', passwordRequest: { id: 'private', origin } }
  await nextTick()
  expect(button('password-request')).toBeNull()
  expect(passwords.list.mock.calls).toHaveLength(1)
})

it('can cancel a pending lookup and falls back to a one-time input if the vault is unavailable', async () => {
  const { state, passwords, button, respondToPassword } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  const lookup = deferred<SavedAccount[]>()
  passwords.list.mockReturnValueOnce(lookup.promise).mockRejectedValueOnce(new Error('unavailable'))
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'lookup', origin } }
  await nextTick()
  expect(passwordInput()).toBeNull()
  button('password-cancel')!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(respondToPassword.mock.calls).toEqual([['session', 'lookup', null]])
  state.value = { ...state.value, passwordRequest: { id: 'fallback', origin } }
  await vi.waitFor(() => expect(passwordInput()).not.toBeNull())
  const input = passwordInput()
  lookup.resolve([{ id: 'discarded', username: 'stale', origin }])
  await lookup.promise
  await nextTick()
  expect(passwordInput()).toBe(input)
  expect(button('password-save')).toBeNull()
  expect(button('password-switch')).toBeNull()
  input.value = 'temporary'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  button('password-submit')!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(respondToPassword.mock.calls.at(-1)).toEqual(['session', 'fallback', 'temporary'])
})

it('discards manual secrets and resets save and reuse consent when changing entry methods', async () => {
  const { button, state, passwords } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  passwords.list.mockResolvedValue([{ id: 'first', username: 'work', origin }, { id: 'second', username: 'personal', origin }])
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'switch', origin, mode: 'login', allowReuse: true } }
  await vi.waitFor(() => expect(button('password-switch')).not.toBeNull())
  expect(button('password-username')).toBeNull()
  expect(button('password-save')).toBeNull()
  button('password-reuse')!.click()
  await nextTick()
  expect(button('password-request')!.textContent).toContain('this tab')
  button('password-switch')!.click()
  await nextTick()
  expect(button('password-use')).toBeNull()
  expect(button('password-reuse')).toBeNull()
  const input = passwordInput()
  input.value = 'discard'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  button('password-save')!.click()
  await nextTick()
  button('password-switch')!.click()
  await nextTick()
  expect(input.value).toBe('')
  expect(passwordInput()).toBeNull()
  expect(button('password-request')!.textContent).not.toContain('this tab')
  button('password-switch')!.click()
  await nextTick()
  expect(passwordInput().value).toBe('')
  expect(button('password-save')!.getAttribute('aria-checked')).toBe('false')
  button('password-switch')!.click()
  await nextTick()
  const choices = document.querySelectorAll<HTMLButtonElement>('[data-testid="browser-password-use"]')
  expect(choices).toHaveLength(2)
  choices[1]!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(passwords.respond.mock.calls).toEqual([[{ sessionId: 'session', requestId: 'switch', choice: 'use', id: 'second', mode: 'login' }]])
})

it('collects both fields privately, suppresses a duplicate paste, and submits exactly once', async () => {
  const { button, state, passwords, respondToPassword } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'joint', origin, mode: 'login', submit: true } }
  await vi.waitFor(() => expect(button('password-username')).not.toBeNull())
  const input = passwordInput()
  const username = document.querySelector<HTMLInputElement>('[data-testid="browser-password-username"]')!
  input.value = 'fixture-secret'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  expect(button('password-submit')!.disabled).toBe(true)
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => input.value } })
  input.dispatchEvent(paste)
  expect(paste.defaultPrevented).toBe(true)
  username.value = 'fixture-account'
  username.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  expect(button('password-submit')!.textContent).toContain('Fill and submit')
  input.focus()
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await nextTick()
  expect(document.activeElement).toBe(button('password-submit'))
  expect(passwords.respond.mock.calls).toEqual([])
  button('password-submit')!.click()
  button('password-submit')!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(respondToPassword.mock.calls).toEqual([])
  expect(passwords.respond.mock.calls).toEqual([[{
    sessionId: 'session',
    requestId: 'joint',
    choice: 'input',
    reply: { kind: 'login', username: 'fixture-account', password: 'fixture-secret', submit: true },
  }]])
  expect(input.value).toBe('')
})

it('does not read saved accounts or offer reuse for an OTP step', async () => {
  const { button, state, passwords } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'step', origin, mode: 'otp' } }
  await nextTick()
  expect(button('password-username')).toBeNull()
  expect(button('password-reuse')).toBeNull()
  expect(button('password-request')!.textContent).toContain('Verification code')
  expect(passwords.list.mock.calls).toEqual([])
  const input = passwordInput()
  input.value = '004812'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  button('password-submit')!.click()
  expect(passwords.respond.mock.calls).toEqual([[{ sessionId: 'session', requestId: 'step', choice: 'input', reply: { kind: 'otp', code: '004812', submit: false } }]])
})

it('keeps saving opt-in and requires an explicit click to update an existing saved login', async () => {
  const { button, state, passwords } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  passwords.list.mockResolvedValue([{ id: 'saved', username: 'fixture', origin }])
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id: 'update', origin, mode: 'login' } }
  await vi.waitFor(() => expect(button('password-switch')).not.toBeNull())
  button('password-switch')!.click()
  await nextTick()
  const name = document.querySelector<HTMLInputElement>('[data-testid="browser-password-username"]')!
  const input = passwordInput()
  name.value = 'fixture'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  input.value = 'synthetic-only'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  expect(button('password-submit')!.textContent).not.toContain('Update')
  button('password-save')!.click()
  await nextTick()
  expect(button('password-submit')!.textContent).toContain('Update')
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await nextTick()
  expect(document.activeElement).toBe(button('password-submit'))
  expect(passwords.respond.mock.calls).toEqual([])
  button('password-submit')!.click()
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(passwords.respond.mock.calls).toEqual([[{
    sessionId: 'session',
    requestId: 'update',
    choice: 'save',
    id: 'saved',
    mode: 'login',
    username: 'fixture',
    password: 'synthetic-only',
  }]])
})

it('makes automatic submission explicit and defaults to a single use of a saved login', async () => {
  const { button, state, passwords } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://example.com'
  passwords.list.mockResolvedValue([{ id: 'saved', username: 'fixture', origin }])
  for (const [submit, reuse] of [[false, true], [true, false], [true, true]] as const) {
    const id = `grant-${submit}-${reuse}`
    state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest: { id, origin, mode: 'login', allowReuse: true, submit } }
    await vi.waitFor(() => expect(button('password-reuse')).not.toBeNull())
    expect(button('password-reuse')!.textContent).toContain('this turn')
    expect(button('password-reuse')!.textContent.includes('submit')).toBe(submit)
    expect(button('password-use')!.textContent.includes('Fill and submit')).toBe(submit)
    if (reuse) {
      button('password-reuse')!.click()
      await nextTick()
    }
    button('password-use')!.click()
    await vi.waitFor(() => expect(button('password-request')).toBeNull())
    expect(passwords.respond.mock.calls.at(-1)).toEqual([{ sessionId: 'session', requestId: id, choice: 'use', id: 'saved', mode: 'login', ...(submit && { submit: true }), ...(reuse && { reuse: true }) }])
  }
})

it('asks for one masked fill without stealing focus or replacing the page', async () => {
  const { button, respondToPassword, state } = mountSurface()
  const response = deferred<boolean>()
  respondToPassword.mockReturnValueOnce(response.promise)
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const guest = button('guest-surface')
  const address = button('address')!
  address.focus()
  expect(button('password-request')).toBeNull()
  const passwordRequest = { id: 'once', origin: 'http://login.example.test:8080' }
  state.value = { ...state.value, controller: 'agent', workState: 'working', passwordRequest }
  await nextTick()
  const panel = button('password-request')!
  expect(button('agent-control')!.contains(panel)).toBe(true)
  expect(button('take-control')!.disabled).toBe(false)
  expect(panel.textContent).toContain(passwordRequest.origin)
  expect(panel.textContent).toContain('unencrypted')
  expect(document.activeElement).toBe(address)
  const input = passwordInput()
  expect(input.type).toBe('password')
  expect(button('password-submit')!.disabled).toBe(true)
  input.value = '  test value  '
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  expect(button('password-submit')!.disabled).toBe(false)
  expect(panel.textContent).not.toContain(input.value)
  const enter = (options: KeyboardEventInit) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options }))
  enter({ isComposing: true })
  enter({ repeat: true })
  enter({ ctrlKey: true })
  expect(input.value).toBe('  test value  ')
  enter({})
  expect(input.value).toBe('')
  button('password-submit')!.click()
  expect(respondToPassword.mock.calls).toEqual([['session', 'once', '  test value  ']])
  response.resolve(true)
  await response.promise
  await nextTick()
  expect(button('password-request')).toBeNull()
  expect(button('guest-surface')).toBe(guest)
})

it('clears local input on replacement or hide and cancels only the current password request', async () => {
  const { button, respondToPassword, state, visible } = mountSurface()
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://login.example.test'
  state.value = { ...state.value, controller: 'agent', passwordRequest: { id: 'first', origin } }
  await vi.waitFor(() => expect(passwordInput()).not.toBeNull())
  expect(button('password-request')!.textContent).not.toContain('unencrypted')
  const first = passwordInput()
  first.value = 'discard'
  first.dispatchEvent(new Event('input', { bubbles: true }))
  state.value = { ...state.value, passwordRequest: { id: 'second', origin } }
  await vi.waitFor(() => expect(passwordInput()?.value).toBe(''))
  expect(first.value).toBe('')
  const second = passwordInput()
  second.value = 'discard'
  second.dispatchEvent(new Event('input', { bubbles: true }))
  visible.value = false
  await nextTick()
  expect(second.value).toBe('')
  expect(button('password-request')).toBeNull()
  visible.value = true
  await vi.waitFor(() => expect(passwordInput()?.value).toBe(''))
  respondToPassword.mockResolvedValueOnce(false)
  passwordInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await vi.waitFor(() => expect(button('password-request')).toBeNull())
  expect(respondToPassword.mock.calls).toEqual([['session', 'second', null]])
  expect(document.querySelector('.n-message')?.textContent).toContain('expired')
})

it('ignores a late password response and leaves the new request available to cancel', async () => {
  const { button, respondToPassword, state } = mountSurface()
  const response = deferred<boolean>()
  respondToPassword.mockReturnValueOnce(response.promise)
  await vi.waitFor(() => expect(button('address')).not.toBeNull())
  const origin = 'https://login.example.test'
  state.value = { ...state.value, controller: 'agent', passwordRequest: { id: 'old', origin } }
  await vi.waitFor(() => expect(passwordInput()).not.toBeNull())
  passwordInput().value = 'example'
  passwordInput().dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  button('password-submit')!.click()
  state.value = { ...state.value, passwordRequest: { id: 'new', origin } }
  await nextTick()
  await vi.waitFor(() => expect(passwordInput()).not.toBeNull())
  const current = passwordInput()
  current.value = 'discard'
  current.dispatchEvent(new Event('input', { bubbles: true }))
  response.resolve(false)
  await response.promise
  await nextTick()
  expect(document.querySelector('.n-message')).toBeNull()
  expect(passwordInput().value).toBe('discard')
  button('password-cancel')!.click()
  expect(current.value).toBe('')
  expect(respondToPassword.mock.calls).toEqual([['session', 'old', 'example'], ['session', 'new', null]])
})

it('keeps download order, unknown sizes and actions in sync without replacing the page', async () => {
  const download: BrowserDownload = { id: 'new', filename: 'new.zip', receivedBytes: 1024, totalBytes: 4096, status: 'progressing', bytesPerSecond: 1024, hasLink: true }
  const entries: BrowserDownload[] = [
    download,
    { ...download, id: 'stream', filename: 'stream.bin', totalBytes: 0, hasLink: false },
    { ...download, id: 'saved', filename: 'saved.txt', status: 'completed' },
    { ...download, id: 'failed', filename: 'failed.txt', status: 'interrupted' },
    { ...download, id: 'cancelled', filename: 'cancelled.txt', status: 'cancelled' },
  ]
  const { button, downloadAction, listeners } = mountSurface(async () => entries.slice())
  await vi.waitFor(() => expect(button('downloads')?.textContent).toContain('2'))
  const guest = button('guest-surface')
  button('downloads')!.click()
  await nextTick()
  const panel = button('downloads-panel')!
  expect([...panel.querySelectorAll('bdi')].map(node => node.textContent)).toEqual(entries.map(item => item.filename))
  expect(panel.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25')
  expect(panel.querySelectorAll('[role="progressbar"]')).toHaveLength(1)
  expect(panel.textContent).toContain('1 KB / 4 KB')
  expect(panel.textContent).toContain('Download failed')
  expect(panel.textContent).toContain('Canceled')
  expect(panel.textContent).toContain('1 KB/s')
  expect(panel.textContent).toContain('3 sec left')
  expect(panel.querySelectorAll('[data-testid="browser-download-pause"]')).toHaveLength(2)
  expect(panel.querySelectorAll('[data-testid="browser-download-retry"]')).toHaveLength(2)
  expect(panel.querySelectorAll('[data-testid="browser-download-more"]')).toHaveLength(4)
  entries[0] = { ...download, status: 'paused' }
  listeners.forEach(listener => listener())
  await vi.waitFor(() => expect(button('download-resume')).not.toBeNull())
  expect(panel.querySelector('li')?.textContent).toContain('Paused')
  expect(panel.querySelector('li')?.textContent).not.toContain('sec left')
  button('download-reveal')!.click()
  expect(downloadAction).toHaveBeenCalledWith('session', 'saved', 'reveal')
  entries[0] = { ...download, status: 'cancelled' }
  button('download-cancel')!.click()
  expect(downloadAction).toHaveBeenCalledWith('session', 'new', 'cancel')
  await vi.waitFor(() => expect(panel.querySelector('li')?.textContent).toContain('Canceled'))
  entries[1] = { ...entries[1]!, status: 'completed' }
  listeners.forEach(listener => listener())
  await vi.waitFor(() => expect(button('download-cancel')).toBeNull())
  expect(button('downloads')).toBeNull()
  expect(button('downloads-panel')).toBe(panel)
  expect(panel.querySelectorAll('[data-download-status="completed"]')).toHaveLength(2)
  expect(button('guest-surface')).toBe(guest)
})

it('distinguishes a failed list from an empty one and keeps action errors with the originating session', async () => {
  const request = deferred<boolean>()
  const list = vi.fn<DesktopBrowserApi['listDownloads']>()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue([{ id: 'saved', filename: 'saved.txt', receivedBytes: 1, totalBytes: 1, status: 'completed' }])
  const { button, downloadAction, state, openDownloadHistory } = mountSurface(list)
  await openDownloadHistory()
  await vi.waitFor(() => expect(button('downloads-panel')?.textContent).toContain('Could not load downloads'))
  button('downloads-panel')!.querySelector<HTMLButtonElement>('[role="status"] button')!.click()
  await vi.waitFor(() => expect(button('download-reveal')).not.toBeNull())
  downloadAction.mockResolvedValueOnce(false).mockReturnValueOnce(request.promise)
  button('download-reveal')!.click()
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('Could not show the file'))
  button('download-reveal')!.click()
  state.value = { ...state.value, sessionId: 'next', pageId: 'next-page' }
  await nextTick()
  request.resolve(false)
  await request.promise
  await nextTick()
  expect(document.querySelectorAll('.n-message')).toHaveLength(1)
})

it('drops the old session’s pending downloads and failures without focusing or opening another tab', async () => {
  const old = deferred<BrowserDownload[]>()
  const { button, state, visible, listeners, openDownloadHistory } = mountSurface(async session => session === 'session' ? old.promise : [])
  await openDownloadHistory()
  expect(button('downloads-panel')?.textContent).toContain('Loading downloads')
  const focus = document.body.appendChild(document.createElement('input'))
  onTestFinished(() => focus.remove())
  focus.focus()
  state.value = { ...state.value, sessionId: 'next', pageId: 'next-page' }
  await nextTick()
  old.reject(new Error('old session closed'))
  await vi.waitFor(() => expect(button('downloads-panel')).toBeNull())
  expect(listeners.size).toBe(1)
  expect(document.activeElement).toBe(focus)
  await openDownloadHistory()
  await vi.waitFor(() => expect(button('downloads-panel')?.textContent).toContain('No downloads yet'))
  visible.value = false
  await nextTick()
  expect(listeners.size).toBe(0)
})

it('announces each visible blocking notice once across state refreshes and tab changes', async () => {
  const { state, visible, surfaceKey, button } = mountSurface()
  await vi.waitFor(() => expect(button('more')).not.toBeNull())
  const initial = state.value
  visible.value = false
  state.value = { ...initial, notice: { id: 'notice-1', kind: 'popup-blocked' } }
  await nextTick()
  expect(document.querySelector('.n-message')).toBeNull()
  visible.value = true
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('Blocked a pop-up'))
  const first = state.value
  state.value = { ...first, title: 'Updated' }
  await nextTick()
  expect(document.querySelectorAll('.n-message')).toHaveLength(1)
  state.value = { ...initial, sessionId: 'next', pageId: 'next-page' }
  await vi.waitFor(() => expect(document.querySelector('.n-message')).toBeNull())
  surfaceKey.value++
  state.value = first
  await nextTick()
  await vi.waitFor(() => expect(button('more')).not.toBeNull())
  await nextTick()
  expect(document.querySelector('.n-message')).toBeNull()
  state.value = { ...first, notice: { id: 'notice-2', kind: 'download-blocked' } }
  await vi.waitFor(() => expect(document.body.textContent).toContain('Blocked a download'))
  state.value = first
  await vi.waitFor(() => expect(document.querySelector('.n-message')).toBeNull())
  expect(button('guest-surface')).not.toBeNull()
})

it('shows download source origin, task info, add-to-draft for regular downloads, hides add-to-draft in incognito, and adds manual screenshots to draft', async () => {
  const entries: BrowserDownload[] = [
    {
      id: 'completed-reg',
      filename: 'guide.pdf',
      receivedBytes: 2048,
      totalBytes: 2048,
      status: 'completed',
      sourceOrigin: 'https://docs.example.test',
      conversationId: 'conv-1',
      sessionClosed: true,
    },
    {
      id: 'failed-regular',
      filename: 'secret.zip',
      receivedBytes: 100,
      totalBytes: 1000,
      status: 'interrupted',
      hasLink: true,
      sourceOrigin: 'https://work.example.test',
    },
  ]
  const state = shallowRef<DesktopBrowserState>({ ...browserState() })
  const importFileToDraft = vi.fn<BrowserDraftAttachmentHost['importFileToDraft']>(async () => ({ status: 'added', targetTitle: 'Task One', isNewTask: false }))
  const openTask = vi.fn<BrowserDraftAttachmentHost['openTask']>(async () => {})
  const readDownloadAttachment = vi.fn<DesktopBrowserApi['readDownloadAttachment']>(async () => ({
    name: 'guide.pdf',
    mimeType: 'application/pdf',
    bytes: new Uint8Array([1, 2, 3]),
  }))
  const captureScreenshotImage = vi.fn<DesktopBrowserApi['captureScreenshotImage']>(async () => ({
    name: 'Example.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([137, 80, 78, 71]),
  }))
  const captureScreenshot = vi.fn<DesktopBrowserApi['captureScreenshot']>(async () => 'copied')
  const api = {
    ensureSession: async () => state.value,
    listDetachedSessions: async () => [],
    onPresentationLocationsChanged: () => () => {},
    movePresentation: async () => {},
    listDownloads: async () => entries.slice(),
    onDownloadsChanged: () => () => {},
    downloadAction: vi.fn<DesktopBrowserApi['downloadAction']>().mockResolvedValue(true),
    clearDownloads: vi.fn<DesktopBrowserApi['clearDownloads']>(),
    downloadDirectory: vi.fn<DesktopBrowserApi['downloadDirectory']>(),
    readDownloadAttachment,
    captureScreenshotImage,
    captureScreenshot,
  }
  const root = document.body.appendChild(document.createElement('main'))
  const app = createApp({ setup() {
    useProvideBrowserDraftAttachmentHost({
      importFileToDraft,
      resolveTaskTitle: id => id === 'conv-1' ? 'Alpha Task' : null,
      openTask,
    })
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: state.value.sessionId, conversationId: null, browserKey: state.value.sessionId },
      guestHost,
      state: state.value,
      openLocalFile: async () => false,
      language: 'en-US',
      visible: true,
      updateState(next) { state.value = next },
      sessionReady() {},
    }) })
  } })
  app.provide(routerKey, createRouter({ history: createMemoryHistory(), routes: [] }))
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })

  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="browser-${id}"]`)
  await vi.waitFor(() => expect(button('more')).not.toBeNull())
  button('more')!.click()
  await vi.waitFor(() => expect(button('downloads-menu')).not.toBeNull())
  button('downloads-menu')!.click()
  await nextTick()

  const panel = button('downloads-panel')!
  expect(panel.textContent).toContain('https://docs.example.test')
  expect(panel.textContent).toContain('Alpha Task')
  expect(panel.textContent).toContain('Original tab closed')

  const retryBtn = panel.querySelector<HTMLButtonElement>('[data-testid="browser-download-retry"]')!
  expect(retryBtn.disabled).toBe(false)

  panel.querySelector<HTMLButtonElement>('[data-testid="browser-download-task"]')!.click()
  expect(openTask).toHaveBeenCalledWith('conv-1')

  button('more')!.click()
  await vi.waitFor(() => expect(button('downloads-menu')).not.toBeNull())
  button('downloads-menu')!.click()
  await nextTick()

  await vi.waitFor(() => expect(button('downloads-panel')?.querySelector('[data-testid="browser-download-add-to-draft"]')).not.toBeNull())
  button('downloads-panel')!.querySelector<HTMLButtonElement>('[data-testid="browser-download-add-to-draft"]')!.click()
  await vi.waitFor(() => expect(importFileToDraft).toHaveBeenCalledOnce())
  expect(readDownloadAttachment).toHaveBeenCalledWith('completed-reg')
  expect(importFileToDraft.mock.calls[0]![0]).toMatchObject({
    title: 'guide.pdf',
    preferredConversationId: 'conv-1',
    allowDirectTarget: true,
  })

  // Test screenshot submenu options and draft / clipboard / file actions via toolbar component
  const { default: DesktopBrowserToolbar } = await import('../DesktopBrowserToolbar.vue')
  const toolbarEl = document.body.appendChild(document.createElement('div'))
  const toolbarEmitted: Array<[string, ...unknown[]]> = []
  const toolbarApp = createApp({
    setup() {
      return () => h(NMessageProvider, null, {
        default: () => h(DesktopBrowserToolbar, {
          canDetach: false,
          busyAction: null,
          language: 'en-US',
          state: state.value,
          address: state.value.url,
          onScreenshot: dest => toolbarEmitted.push(['screenshot', dest]),
        }),
      })
    },
  })
  toolbarApp.mount(toolbarEl)
  await nextTick()
  const dropdownVNode = toolbarApp._instance?.subTree as { component?: { subTree?: unknown } } | undefined
  void dropdownVNode
  toolbarEl.querySelector<HTMLButtonElement>('[data-testid="browser-more"]')!.click()
  await nextTick()
  // Trigger submenu selection through the rendered NDropdown options
  const dropdowns = [...document.querySelectorAll('.n-dropdown-menu')]
  expect(dropdowns.length).toBeGreaterThan(0)
  toolbarApp.unmount()
  toolbarEl.remove()
  expect(toolbarEmitted).toEqual([])

  // Verify DesktopBrowserToolbar -> screenshot emits work end-to-end with DesktopBrowserContextSurface
  const hostComp = app._instance
  const findSurface = (vnode: unknown): { proxy?: unknown, component?: { subTree?: unknown, emitsOptions?: unknown, props?: unknown, setupState?: unknown } } | null => {
    if (!vnode || typeof vnode !== 'object')
      return null
    const node = vnode as { type?: unknown, component?: { subTree?: unknown, type?: unknown, setupState?: Record<string, unknown> }, children?: unknown }
    if (node.component?.type === DesktopBrowserToolbar)
      return node as never
    if (node.component?.subTree) {
      const found = findSurface(node.component.subTree)
      if (found)
        return found
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const found = findSurface(child)
        if (found)
          return found
      }
    }
    return null
  }
  const toolbarNode = findSurface(hostComp?.subTree) as { component?: { emit?: (e: string, v: unknown) => void, setupState?: { menuOptions?: Array<{ key: string, children?: Array<{ key: string, label: string }> }> } } } | null
  expect(toolbarNode).not.toBeNull()
  const shotOption = toolbarNode!.component!.setupState!.menuOptions!.find(opt => opt.key === 'capture-screenshot')!
  expect(shotOption.children?.map(c => c.key)).toEqual(['draft', 'clipboard', 'file'])
  expect(shotOption.children?.map(c => c.label)).toEqual(['Add to conversation', 'Copy to clipboard', 'Save to file…'])

  toolbarNode!.component!.emit!('screenshot', 'draft')
  await vi.waitFor(() => expect(captureScreenshotImage).toHaveBeenCalledWith('session'))
  await vi.waitFor(() => expect(importFileToDraft).toHaveBeenCalledTimes(2))
  expect(importFileToDraft.mock.calls[1]![0]).toMatchObject({
    title: 'Example.png',
    allowDirectTarget: true,
  })

  toolbarNode!.component!.emit!('screenshot', 'clipboard')
  await vi.waitFor(() => expect(captureScreenshot).toHaveBeenCalledWith('session', 'clipboard'))

  toolbarNode!.component!.emit!('screenshot', 'file')
  await vi.waitFor(() => expect(captureScreenshot).toHaveBeenCalledWith('session', 'file'))

  state.value = { ...state.value, sessionId: 'inc-session', pageId: 'inc-page', profileMode: 'incognito' }
  await nextTick()
  button('more')!.click()
  await vi.waitFor(() => expect(button('downloads-menu')).not.toBeNull())
  button('downloads-menu')!.click()
  await nextTick()
  expect(document.querySelector('[data-testid="browser-download-add-to-draft"]')).toBeNull()
})
