import type { PairingCode } from '@buddy-shared/privateNetwork/management'
import type { IncomingConnections } from './useIncomingConnections'
import { useIntervalFn } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useConnections } from '../connectionsContext'

export function useMobilePairing(state: IncomingConnections) {
  const { language } = useDesktopUi()
  const { t } = useBuddyI18n(language)
  const message = useMessage()
  const { api } = useConnections()
  const { devices, status, act, disabled, unavailable, accepting } = state
  const ticket = shallowRef<PairingCode>()
  const pin = shallowRef('')
  const expired = shallowRef(false)
  const queued = shallowRef(true)
  const now = shallowRef(Date.now())
  const seconds = computed(() => ticket.value ? Math.max(0, Math.ceil((Date.parse(ticket.value.expiresAt) - now.value) / 1000)) : 0)
  const remaining = computed(() => [Math.floor(seconds.value / 60), seconds.value % 60].map(value => String(value).padStart(2, '0')).join(':'))
  const qr = computed(() => ticket.value && pin.value ? JSON.stringify(ticket.value) : '')
  const fingerprint = computed(() => ticket.value?.spkiPin.replace(/^sha256\//, '').slice(0, 12))
  const canIssue = computed(() => !disabled.value && !unavailable.value && accepting.value)
  const pairedId = shallowRef<string>()
  const paired = computed(() => devices.value.find(device => device.deviceId === pairedId.value))
  let previous = new Set<string>()
  let revision = 0

  async function cancel() {
    const current = ticket.value
    ticket.value = undefined
    pin.value = ''
    if (current)
      await api.cancelPairing({ ticketId: current.ticketId })
  }

  function end() {
    const request = ++revision
    void cancel().catch(() => {
      if (request === revision)
        message.error(t('desktop.settings.devices.failed'))
    })
  }

  function checkExpiry() {
    now.value = Date.now()
    if (ticket.value && !seconds.value) {
      expired.value = true
      end()
    }
  }

  function issue() {
    if (!canIssue.value)
      return
    const request = ++revision
    queued.value = false
    expired.value = false
    pairedId.value = undefined
    return act(async () => {
      try {
        await cancel()
        if (request !== revision)
          return
        const existing = await api.devices({})
        if (request !== revision)
          return
        previous = new Set(existing.map(device => device.deviceId))
        const next = await api.issuePairing({})
        if (request !== revision) {
          await api.cancelPairing({ ticketId: next.ticketId })
          return
        }
        ticket.value = next
        const result = await api.pairingPin({ ticketId: next.ticketId })
        checkExpiry()
        if (request === revision)
          pin.value = result.pin
      }
      catch (error) {
        if (request !== revision)
          return
        await cancel()
        throw error
      }
    })
  }

  useIntervalFn(checkExpiry, 1000)
  watch(devices, (list) => {
    if (!ticket.value)
      return
    const paired = list.find(device => !previous.has(device.deviceId))
    if (paired) {
      pairedId.value = paired.deviceId
      end()
    }
  })
  watch([
    () => status.value?.enabled,
    () => status.value?.state,
    () => status.value?.spkiPin,
    () => status.value?.channels.lan,
    () => status.value?.channels.tailscale,
    () => status.value?.channels.relay,
    () => status.value?.endpoints.lan,
    () => status.value?.endpoints.tailscale,
    () => status.value?.relay?.state === 'online' ? status.value.relay.origin : null,
    () => status.value?.relay?.login,
  ], () => {
    end()
    queued.value = !pairedId.value && !expired.value
  }, { flush: 'sync' })
  watch([canIssue, queued], ([ready, pending]) => {
    if (ready && pending)
      void issue()
  }, { immediate: true })
  onScopeDispose(end)
  return { ticket, qr, pin, fingerprint, expired, remaining, canIssue, issue, paired }
}
