// @vitest-environment jsdom
import type { DeliveryChangeKind, DeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { ExtensionReview } from '@buddy-shared/extensions/extensionApi'
import type { MessageChannelApi, MessageChannelConnection, MessageChannelProvider, MessageChannelSnapshot } from '@buddy-shared/messageChannels/messageChannelApi'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { extensionManifestSchema } from '@buddy-shared/extensions/extensionManifest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { desktopPageRoutes, resolveDesktopPageId } from '@/shared/navigation/desktopPages'
import { DESKTOP_ROUTE_NAMES, desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import { connectionsPage, messageChannelsLocation } from '../../routes'
import ConnectionToolbar from '../../widgets/ConnectionToolbar.vue'

const provider: MessageChannelProvider = { providerId: 'test.plugin:group', extensionId: 'test.plugin', name: 'Group bot', protocol: 'feishu-webhook' }
const manifest = extensionManifestSchema.parse({
  schemaVersion: 1,
  apiVersion: 5,
  executionScope: 'service',
  engines: { lexora: '*' },
  version: '1.0.0',
  id: provider.extensionId,
  name: 'Reports',
  entry: 'format.js',
  permissions: { messageChannels: [provider.protocol] },
  contributes: { messageChannels: [{ id: 'group', name: provider.name, protocol: provider.protocol }] },
})
const review: ExtensionReview = { manifest, development: false, token: 'review-only', currentVersion: null, addedPermissions: ['messageChannels:feishu-webhook'], sha256: 'sample' }
const connection: MessageChannelConnection = { providerId: provider.providerId, connectionId: 'connection', protocol: provider.protocol, name: 'News', enabled: true, status: 'ready' }
const target = { connectionId: connection.connectionId, targetId: 'target', bindingId: 'binding', name: 'Reports' }
const binding = { targetId: target.targetId, bindingId: target.bindingId }
const rule: DeliveryRule = { scope: 'automation', ruleId: 'rule', revision: 1, enabled: true, targets: [binding], automationId: 'plan', automationRevision: 1, trigger: 'completed', content: 'status' }
const extensions = {
  api: { selectPackage: vi.fn(), cancelInstall: vi.fn(async () => {}), enable: vi.fn() },
  installed: shallowRef<{ manifest: typeof manifest, compatible: boolean, enabled: boolean }[]>([]),
  error: shallowRef(''),
  install: vi.fn(),
  runOperation: async (_: string, action: () => Promise<void>) => {
    await action()
    return true
  },
  busyIds: new Set<string>(),
}
vi.mock('../../connectionsContext', () => ({ useConnections: () => ({ incomingAllowed: shallowRef(false), platform: shallowRef('linux') }) }))
vi.mock('@/modules/extensions', () => ({ useExtensionContext: () => ({ state: extensions }) }))
vi.mock('@/modules/automations', () => ({ useAutomationContext: () => ({ automations: { automations: shallowRef({ items: [{ id: 'plan', name: 'Morning reports' }] }) } }) }))

let unmount: () => void
beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, addListener() {}, removeListener() {} }))
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} })
  extensions.installed.value = []
})
afterEach(() => {
  unmount?.()
  document.body.innerHTML = ''
})
async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}
function button(label: string) {
  const found = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === label)
  if (!found)
    throw new Error(`Missing button: ${label}`)
  return found
}
async function click(label: string) {
  button(label).click()
  await flush()
}
function input(index: number, value: string) {
  const field = document.querySelectorAll<HTMLInputElement>('form input')[index]!
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}
const submit = () => document.querySelector<HTMLButtonElement>('form button[type="submit"]')!
async function confirm() {
  await nextTick()
  submit().click()
  await flush()
}
async function chooseProvider() {
  document.querySelector<HTMLButtonElement>('form button.ui-focus-ring')!.click()
  await flush()
}
async function mount(snapshot: MessageChannelSnapshot, rules: DeliveryRule[] = []) {
  let changed!: () => void
  let deliveryChanged!: (kind: DeliveryChangeKind) => void
  const api = {
    list: vi.fn(async () => structuredClone(snapshot)),
    onChanged: (listener: () => void) => {
      changed = listener
      return () => {}
    },
    saveConnection: vi.fn<MessageChannelApi['saveConnection']>(),
    saveTarget: vi.fn(),
    removeTarget: vi.fn(async () => true),
    removeConnection: vi.fn(async () => true),
    setEnabled: vi.fn(),
    test: vi.fn<MessageChannelApi['test']>().mockResolvedValue({ status: 'unknown' }),
    beginLogin: vi.fn<MessageChannelApi['beginLogin']>(),
    pollLogin: vi.fn(),
    cancelLogin: vi.fn(async () => true),
  } satisfies MessageChannelApi
  const delivery = {
    listRules: vi.fn(async () => rules),
    onChanged: (listener: typeof deliveryChanged) => {
      deliveryChanged = listener
      return () => {}
    },
  }
  const hidden = new Set<() => void>()
  const onHidden = (listener: () => void) => {
    hidden.add(listener)
    return () => hidden.delete(listener)
  }
  vi.stubGlobal('lexoraDesktop', { app: { onHidden }, localChat: { messageChannels: api, delivery } })
  const empty = { render: () => null }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      ...desktopPageRoutes([connectionsPage]),
      { path: '/plugins', name: DESKTOP_ROUTE_NAMES.extensions, component: empty },
      { path: '/automation/:automationId', name: DESKTOP_ROUTE_NAMES.automationsEdit, component: empty },
    ],
  })
  await router.push(messageChannelsLocation())
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup() {
      useProvideDesktopUi({ language: shallowRef('en-US'), isDark: shallowRef(false), userName: shallowRef(''), appSidebarCollapsed: shallowRef(false), chat: shallowRef(DEFAULT_DESKTOP_CHAT_PREFERENCES) })
      return () => h(RouterView)
    },
  })
  app.use(router).mount(root)
  unmount = () => app.unmount()
  await flush()
  return { root, router, api, delivery, change: () => changed(), deliveryChange: (kind: DeliveryChangeKind) => deliveryChanged(kind), hide: () => hidden.forEach(listener => listener()), hidden }
}

it('limits map shortcuts and incoming network controls to the device tab', async () => {
  const { router, root } = await mount({ providers: [], connections: [], targets: [] })
  const select = vi.fn()
  const configure = vi.fn()
  router.addRoute({
    path: '/device-toolbar',
    component: {
      render: () => h(ConnectionToolbar, {
        nodes: [{ id: 'runtime', kind: 'runtime', name: 'Runtime', status: 'idle', description: '' }],
        active: true,
        disabled: false,
        busy: false,
        wslSupported: true,
        onSelect: select,
        onConfigure: configure,
      }),
    },
  })
  await router.push('/device-toolbar')
  await flush()
  const search = root.querySelector('input')!
  const shortcut = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }))
  expect(shortcut()).toBe(false)
  expect(document.activeElement).toBe(search)
  search.value = 'Runtime'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(select).toHaveBeenLastCalledWith('runtime')
  root.querySelector<HTMLElement>('[role="switch"]')!.click()
  expect(configure).toHaveBeenCalledExactlyOnceWith(true)
  root.querySelector<HTMLAnchorElement>('a[href="/connections/channels"]')!.click()
  await flush()
  expect(root.querySelector('[role="switch"]')).toBeNull()
  expect(shortcut()).toBe(true)
})

it('keeps the device deep link, offers only installed channels, and waits for real package review before continuing', async () => {
  const snapshot: MessageChannelSnapshot = { providers: [], connections: [], targets: [] }
  const { root, router } = await mount(snapshot)
  expect(router.currentRoute.value.path).toBe('/connections/channels')
  expect(resolveDesktopPageId(router.currentRoute.value)).toBe('lexora.connections')
  expect(router.resolve('/connections?runtime=1').name).toBe(DESKTOP_ROUTE_NAMES.connections)
  expect(root.querySelector('nav a')?.getAttribute('href')).toBe('/connections')
  await click('Add channel')
  expect(document.body.textContent).not.toContain('Feishu')
  extensions.api.selectPackage.mockResolvedValueOnce(review)
  extensions.install.mockImplementationOnce(async () => {
    snapshot.providers.push(provider)
    return true
  })
  await click('Install from package')
  expect(extensions.install).not.toHaveBeenCalled()
  const approve = document.querySelector<HTMLButtonElement>('[data-testid="extension-confirm-install"]')!
  expect(approve).toBeTruthy()
  approve.click()
  await flush()
  expect(extensions.install).toHaveBeenCalledExactlyOnceWith(review, true, [], false)
  await chooseProvider()
  expect(document.querySelector('form')?.textContent).toContain('Webhook URL')
})

it('enables a declared plugin and clears write-only secrets on failure, cancellation and retry', async () => {
  const snapshot: MessageChannelSnapshot = { providers: [], connections: [], targets: [] }
  extensions.installed.value = [{ manifest, enabled: false, compatible: true }]
  extensions.api.enable.mockImplementationOnce(async () => {
    extensions.installed.value = []
    snapshot.providers.push(provider)
  })
  const { api, router } = await mount(snapshot)
  await click('Add channel')
  await click('Enable plugin')
  expect(extensions.api.enable).toHaveBeenCalledExactlyOnceWith(provider.extensionId, true)
  await chooseProvider()
  expect(document.querySelectorAll('form input[type="password"]')).toHaveLength(2)
  input(1, 'fake-write-only-webhook')
  input(2, 'fake-signing-key')
  api.saveConnection.mockRejectedValueOnce(new Error('fake-write-only-webhook'))
  await confirm()
  expect(document.body.innerHTML).not.toContain('fake-write-only-webhook')
  expect(document.querySelector('form')?.textContent).toContain('system credential storage')
  expect([...document.querySelectorAll<HTMLInputElement>('form input[type="password"]')].every(item => !item.value)).toBe(true)
  input(1, 'discard-me')
  await click('Cancel')
  await click('Add channel')
  await chooseProvider()
  expect(document.querySelector<HTMLInputElement>('form input[type="password"]')!.value).toBe('')
  input(0, connection.name)
  input(1, 'new-value')
  api.saveConnection.mockImplementationOnce(async () => {
    snapshot.connections.push(connection)
    snapshot.targets.push(target)
    return connection
  })
  await confirm()
  expect(api.saveConnection).toHaveBeenLastCalledWith({ name: 'News', providerId: provider.providerId, protocol: 'feishu-webhook', webhook: 'new-value' })
  expect(router.currentRoute.value.path).toBe('/connections/channels/connection')
  expect(document.body.textContent).toContain(target.name)
  expect(api.test).not.toHaveBeenCalled()
})

it('requires a current binding for external tests, reports uncertainty, and shows impact before pause or replacement', async () => {
  const snapshot = { providers: [provider], connections: [connection], targets: [target] }
  const stale: DeliveryRule = { ...rule, ruleId: 'stale', targets: [{ ...binding, bindingId: 'old' }] }
  const { api, root, change, delivery, deliveryChange } = await mount(snapshot, [rule, stale])
  expect(root.textContent).toContain('Binding expired')
  await click('Send test message')
  expect(api.test).not.toHaveBeenCalled()
  await confirm()
  expect(api.test).toHaveBeenCalledExactlyOnceWith(binding)
  expect(root.textContent).toContain('avoid duplicates')
  await click('Pause')
  expect(document.querySelector('form')!.textContent).toContain('Morning reports')
  expect(api.setEnabled).not.toHaveBeenCalled()
  await confirm()
  expect(api.setEnabled).toHaveBeenCalledExactlyOnceWith({ connectionId: 'connection', enabled: false })
  await click('Reconnect')
  expect(document.querySelector('form')!.textContent).toContain('invalidates all previous')
  expect(document.querySelector('form')!.textContent).toContain('Morning reports')
  await click('Cancel')
  await click('Send test message')
  snapshot.targets[0] = { ...target, bindingId: 'new' }
  change()
  await flush()
  expect(document.querySelector('form')).toBeNull()
  expect(root.textContent).not.toContain('avoid duplicates')
  const reads = delivery.listRules.mock.calls.length
  deliveryChange('records')
  await flush()
  expect(delivery.listRules).toHaveBeenCalledTimes(reads)
  delivery.listRules.mockRejectedValueOnce(new Error('unavailable'))
  deliveryChange('rules')
  await flush()
  expect(button('Disconnect').disabled).toBe(true)
  await click('Retry')
  expect(button('Disconnect').disabled).toBe(false)
})

it('validates safe Telegram IDs and deletes only the reviewed target binding', async () => {
  const protocol = 'telegram-bot' as const
  const { api } = await mount({ providers: [{ ...provider, protocol }], connections: [{ ...connection, protocol }], targets: [target] }, [rule])
  await click('Add recipient')
  input(0, 'New chat')
  for (const invalid of ['@someone', '-0001', '9007199254740992', '0']) {
    input(1, invalid)
    await nextTick()
    expect(submit().disabled).toBe(true)
  }
  input(1, '-12345')
  await confirm()
  expect(api.saveTarget).toHaveBeenCalledExactlyOnceWith({ name: 'New chat', chatId: '-12345', connectionId: 'connection' })
  await click('Delete')
  expect(document.querySelector('form')!.textContent).toContain('Morning reports')
  expect(api.removeTarget).not.toHaveBeenCalled()
  await confirm()
  expect(api.removeTarget).toHaveBeenCalledExactlyOnceWith(binding)
})

it('restores the original plugin without creating a second connection or redirecting stale rules', async () => {
  const snapshot: MessageChannelSnapshot = { providers: [], connections: [{ ...connection, status: 'unavailable', enabled: false }], targets: [{ ...target, bindingId: 'revoked' }] }
  extensions.installed.value = [{ manifest, enabled: false, compatible: true }]
  extensions.api.enable.mockImplementationOnce(async () => {
    snapshot.providers.push(provider)
    snapshot.connections[0] = { ...connection, enabled: false, status: 'expired' }
    extensions.installed.value = []
  })
  const { api, root } = await mount(snapshot, [rule])
  await click('Install or enable plugin')
  await click('Enable plugin')
  expect(document.querySelector('form')).toBeNull()
  expect(root.textContent).toContain('Reconnection required')
  expect(root.textContent).toContain('Binding expired')
  expect(api.saveConnection).not.toHaveBeenCalled()
  await click('Reconnect')
  expect(document.querySelector('form')?.textContent).toContain('Morning reports')
  input(1, 'new-hook')
  api.saveConnection.mockResolvedValueOnce(connection)
  await confirm()
  expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: 'connection', webhook: 'new-hook' }))
  await click('Disconnect')
  expect(document.querySelector('form')?.textContent).toContain('permanently removes')
  expect(api.removeConnection).not.toHaveBeenCalled()
  await confirm()
  expect(api.removeConnection).toHaveBeenCalledExactlyOnceWith({ connectionId: 'connection' })
})

it('cancels pending package reviews when leaving the channel page', async () => {
  const { router } = await mount({ providers: [], connections: [], targets: [] })
  extensions.api.selectPackage.mockResolvedValueOnce(review)
  await click('Add channel')
  await click('Install from package')
  await router.push(desktopRouteLocations.extensions())
  await flush()
  expect(extensions.api.cancelInstall).toHaveBeenCalledExactlyOnceWith(review.token)
  expect(extensions.install).not.toHaveBeenCalled()
})

it('shows a safe error instead of an empty list when existing credentials become unreadable', async () => {
  const { api, change, root } = await mount({ providers: [provider], connections: [connection], targets: [target] })
  api.list.mockRejectedValueOnce(new Error('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE /private/fake-vault'))
  change()
  await flush()
  expect(root.textContent).toContain('system credential storage')
  expect(root.textContent).not.toMatch(/No message channels yet|Add channel|fake-vault|MESSAGE_CHANNEL_STORAGE_UNAVAILABLE/)
  await click('Retry')
  expect(root.textContent).toContain(connection.name)
})

it('discards credentials and recipient drafts when the desktop window hides, with no permanent subscription', async () => {
  const protocol = 'telegram-bot' as const
  const { api, hide, hidden } = await mount({ providers: [{ ...provider, protocol }], connections: [{ ...connection, protocol }], targets: [target] })
  expect(hidden.size).toBe(0)
  await click('Reconnect')
  input(1, 'temporary-token')
  hide()
  await flush()
  expect(document.querySelector('form')).toBeNull()
  expect(hidden.size).toBe(0)
  await click('Reconnect')
  expect(document.querySelector<HTMLInputElement>('form input[type="password"]')!.value).toBe('')
  await click('Cancel')
  await click('Add recipient')
  input(1, '-10001234')
  hide()
  await flush()
  expect(document.querySelector('form')).toBeNull()
  expect(hidden.size).toBe(0)
  expect(api.saveConnection).not.toHaveBeenCalled()
  expect(api.saveTarget).not.toHaveBeenCalled()
})

it.each(['waiting', 'need_verifycode', 'pairing'])('clears WeChat %s on hide and never restarts login on focus', async (status) => {
  const { api, hide, hidden } = await mount({ providers: [{ ...provider, protocol: 'weixin-ilink' }], connections: [], targets: [] })
  await click('Add channel')
  await chooseProvider()
  vi.useFakeTimers()
  const session = { sessionId: 'session', expiresAt: new Date(Date.now() + 60000).toISOString() }
  api.beginLogin.mockResolvedValueOnce({ ...session, status: 'waiting', qrCode: 'local-qr' })
  api.pollLogin.mockResolvedValueOnce({ ...session, status, pairingCode: status === 'pairing' ? 'TEMPORARY' : undefined })
  submit().click()
  await vi.advanceTimersByTimeAsync(0)
  expect(document.querySelector('form svg path')).toBeTruthy()
  if (status !== 'waiting')
    await vi.advanceTimersByTimeAsync(1000)
  if (status === 'need_verifycode') {
    input(0, '012345')
    await vi.advanceTimersByTimeAsync(3000)
    expect(document.querySelector<HTMLInputElement>('form input')?.value).toBe('012345')
  }
  if (status === 'pairing')
    expect(document.body.textContent).toContain('TEMPORARY')
  hide()
  await nextTick()
  expect(document.querySelector('form')).toBeNull()
  expect(document.body.textContent).not.toContain('TEMPORARY')
  expect(hidden.size).toBe(0)
  expect(api.cancelLogin).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session' })
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(65000)
  expect(api.beginLogin).toHaveBeenCalledOnce()
  expect(api.pollLogin).toHaveBeenCalledTimes(status === 'waiting' ? 0 : 1)
  expect(document.querySelector('form')).toBeNull()
})

it('distinguishes unsaved WeChat expiration from a generic blocked receipt without exposing host codes', async () => {
  const protocol = 'weixin-ilink' as const
  const { api, root } = await mount({ providers: [{ ...provider, protocol }], connections: [{ ...connection, protocol }], targets: [target] })
  api.test.mockResolvedValueOnce({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED_UNSAVED' })
  await click('Send test message')
  await confirm()
  expect(root.textContent).toContain('could not save its expired status')
  expect(root.textContent).not.toContain('WEIXIN_SESSION_EXPIRED_UNSAVED')
})

it('encodes WeChat QR data locally and cancels the session on navigation', async () => {
  const { api, router } = await mount({ providers: [{ ...provider, protocol: 'weixin-ilink' }], connections: [], targets: [] })
  api.beginLogin.mockResolvedValueOnce({ sessionId: 'session', expiresAt: new Date(Date.now() + 60000).toISOString(), status: 'waiting', qrCode: 'https://never-fetch.invalid/payload' })
  await click('Add channel')
  await chooseProvider()
  expect(document.querySelector('form')?.textContent).toContain('No groups')
  await confirm()
  expect(document.querySelector('form svg path')).toBeTruthy()
  expect(document.body.innerHTML).not.toContain('never-fetch.invalid')
  await router.push(desktopRouteLocations.extensions())
  await flush()
  expect(api.cancelLogin).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session' })
})
