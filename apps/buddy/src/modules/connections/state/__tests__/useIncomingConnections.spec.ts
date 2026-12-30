// @vitest-environment jsdom
import type { PairedDevice, PrivateNetworkManagementApi, PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import type { IncomingConnections } from '../useIncomingConnections'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useProvideConnections } from '../../connectionsContext'
import { useIncomingConnections } from '../useIncomingConnections'

vi.mock('naive-ui', () => ({ useMessage: () => ({ error: vi.fn() }) }))
vi.mock('@/shared/ui/desktopUiContext', () => ({ useDesktopUi: () => ({ language: shallowRef('zh-CN') }) }))

const status: PrivateNetworkStatus = {
  enabled: true,
  state: 'listening',
  channels: { lan: true, relay: false, tailscale: false },
  endpoints: { lan: null, tailscale: null },
  bindAddress: null,
  endpoint: null,
  port: null,
  spkiPin: null,
  cloudAccount: null,
  cloudAuthorization: null,
  relay: null,
  errorCode: null,
}
const device: PairedDevice = {
  deviceId: 'phone',
  name: 'Phone',
  grantGeneration: '1',
  state: 'active',
  routes: [{ channel: 'lan' }],
  createdAt: '2026-01-01T00:00:00Z',
  confirmedAt: null,
  lastSeenAt: null,
  expiresAt: '2027-01-01T00:00:00Z',
  absoluteExpiresAt: '2027-01-01T00:00:00Z',
}

function fixture(connected = true) {
  vi.useFakeTimers()
  const api = {
    devices: vi.fn<PrivateNetworkManagementApi['devices']>().mockResolvedValue([device]),
    status: vi.fn<PrivateNetworkManagementApi['status']>().mockResolvedValue(status),
    configure: vi.fn<PrivateNetworkManagementApi['configure']>(),
    revoke: vi.fn<PrivateNetworkManagementApi['revoke']>().mockResolvedValue({ ok: true }),
    resetIdentity: vi.fn(),
    issuePairing: vi.fn(),
    cancelPairing: vi.fn(),
    pairingPin: vi.fn(),
    cloudLogin: vi.fn(),
    cancelCloudLogin: vi.fn(),
    cloudLogout: vi.fn(),
    refreshCloudAccount: vi.fn(),
  }
  const inspect = vi.fn()
  const listDistributions = vi.fn()
  const listHosts = vi.fn()
  vi.stubGlobal('lexoraDesktop', { app: { ssh: { listHosts }, wsl: { supported: true, listDistributions }, workspaceRuntime: { inspect } } })
  const ready = shallowRef(connected)
  const visible = shallowRef(false)
  let page!: IncomingConnections
  const Page = { setup() {
    page = useIncomingConnections()
    return () => null
  } }
  const app = createApp({ setup() {
    useProvideConnections({
      api,
      ready,
      hostName: shallowRef('Desktop'),
      platform: shallowRef('linux' as const),
      actions: { spaces: shallowRef([]), createSpaceForTask: vi.fn(), openTaskWindow: vi.fn(), openTerminal: vi.fn() },
    })
    return () => visible.value ? h(Page) : null
  } })
  app.mount(document.createElement('div'))
  onTestFinished(() => app.unmount())
  async function show(value = true) {
    visible.value = value
    await nextTick()
    return page
  }
  return { api, ready, show, inspect, listDistributions, listHosts }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reads devices only while mounted, settling the first list independently of status and ignoring late polls', async () => {
  const { api, show, inspect, listDistributions, listHosts } = fixture()
  await vi.advanceTimersByTimeAsync(10000)
  expect(api.status).toHaveBeenCalledOnce()
  for (const read of [api.devices, inspect, listDistributions, listHosts])
    expect(read).not.toHaveBeenCalled()
  const pending = Promise.withResolvers<PrivateNetworkStatus>()
  api.status.mockReturnValueOnce(pending.promise)
  const first = await show()
  expect(first.loaded.value).toBe(true)
  expect(first.devices.value).toEqual([device])
  pending.resolve(status)
  const late = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(late.promise)
  await vi.advanceTimersByTimeAsync(5000)
  expect(api.devices).toHaveBeenCalledTimes(2)
  await show(false)
  await vi.advanceTimersByTimeAsync(10000)
  expect(api.devices).toHaveBeenCalledTimes(2)
  const retry = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(retry.promise)
  const next = await show()
  expect(next.loaded.value).toBe(false)
  expect(next.devices.value).toEqual([device])
  expect(next.accepting.value).toBe(true)
  expect(next.disabled.value).toBe(false)
  expect(next.revokeDisabled.value).toBe(true)
  await next.revoke(device.deviceId)
  expect(api.revoke).not.toHaveBeenCalled()
  retry.resolve([{ ...device, state: 'revoked' }, { ...device, deviceId: 'tablet', state: 'pending' }])
  await nextTick()
  late.resolve([device])
  await nextTick()
  expect(next.devices.value.map(item => item.deviceId)).toEqual(['tablet'])
})

it('keeps failed and disconnected snapshots unavailable across visits until a successful read', async () => {
  const { ready, api, show } = fixture(false)
  const page = await show()
  expect(page.loaded.value).toBe(true)
  expect(page.unavailable.value).toBe(true)
  ready.value = true
  await vi.advanceTimersByTimeAsync(0)
  expect(page.accepting.value).toBe(true)
  await show(false)
  ready.value = false
  ready.value = true
  await vi.advanceTimersByTimeAsync(0)
  const read = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(read.promise)
  const disconnected = await show()
  expect(disconnected.devices.value).toEqual([device])
  expect(disconnected.accepting.value).toBe(false)
  read.reject(new Error('offline'))
  await nextTick()
  expect(disconnected.loaded.value).toBe(true)
  expect(disconnected.unavailable.value).toBe(true)
  await show(false)
  const retry = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(retry.promise)
  const next = await show()
  expect(next.unavailable.value).toBe(true)
  expect(next.devices.value).toEqual([device])
  retry.resolve([device])
  await vi.advanceTimersByTimeAsync(0)
  expect(next.accepting.value).toBe(true)
})

it('does not revive old routes when status recovers before the next device read', async () => {
  const { api, show } = fixture()
  const page = await show()
  await vi.advanceTimersByTimeAsync(0)
  const pending = Promise.withResolvers<PairedDevice[]>()
  api.status.mockRejectedValueOnce(new Error('offline'))
  api.devices.mockReturnValueOnce(pending.promise)
  const refresh = page.refresh()
  await vi.advanceTimersByTimeAsync(0)
  expect(page.unavailable.value).toBe(true)
  pending.resolve([device])
  await refresh
  await show(false)
  const retry = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(retry.promise)
  const next = await show()
  await vi.advanceTimersByTimeAsync(0)
  expect(next.status.value).toEqual(status)
  expect(next.accepting.value).toBe(false)
  retry.resolve([device])
  await vi.advanceTimersByTimeAsync(0)
  expect(next.accepting.value).toBe(true)
})

it('does not restore revoked devices on a failed reload or a successful read started before revocation completed', async () => {
  const { api, show } = fixture()
  api.devices.mockResolvedValueOnce([device, { ...device, deviceId: 'tablet' }])
  const page = await show()
  await vi.advanceTimersByTimeAsync(0)
  api.devices.mockRejectedValueOnce(new Error('offline'))
  await page.revoke('tablet')
  expect(page.devices.value).toEqual([device])
  expect(page.unavailable.value).toBe(true)
  await page.refresh()
  const removal = Promise.withResolvers<{ ok: true }>()
  api.revoke.mockReturnValueOnce(removal.promise)
  const revoking = page.revoke(device.deviceId)
  await show(false)
  const pending = Promise.withResolvers<PairedDevice[]>()
  api.devices.mockReturnValueOnce(pending.promise)
  const next = await show()
  removal.resolve({ ok: true })
  await revoking
  pending.resolve([device])
  await nextTick()
  expect(next.loaded.value).toBe(true)
  expect(next.devices.value).toEqual([])
})

it('invalidates old configuration responses after reconnect and drops grants even if identity recreation fails', async () => {
  const { api, ready, show } = fixture()
  const page = await show()
  await vi.advanceTimersByTimeAsync(0)
  const pending = Promise.withResolvers<PrivateNetworkStatus>()
  api.configure.mockReturnValueOnce(pending.promise)
  const disabling = page.configure(false)
  ready.value = false
  ready.value = true
  await vi.advanceTimersByTimeAsync(0)
  pending.resolve({ ...status, enabled: false })
  expect(await disabling).toBe(false)
  expect(page.accepting.value).toBe(true)
  api.devices.mockRejectedValueOnce(new Error('offline'))
  api.resetIdentity.mockRejectedValueOnce(new Error('identity failed'))
  expect(await page.resetIdentity(() => api.resetIdentity({}))).toBe(false)
  expect(page.devices.value).toEqual([])
  expect(page.unavailable.value).toBe(true)
})
