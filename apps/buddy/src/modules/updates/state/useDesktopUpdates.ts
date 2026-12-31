import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { DesktopUpdateAction, DesktopUpdateCheckFailure, DesktopUpdateCheckResult, DesktopUpdateState } from '@buddy-electron/shared/desktopUpdates'
import type { DesktopNotification } from '@/modules/notifications/contracts'
import { isDesktopVersionAllowed } from '@buddy-electron/shared/desktopUpdates'
import { computed, readonly, shallowRef } from 'vue'

export function useDesktopUpdates(app: Pick<LexoraDesktopApi['app'], 'checkForUpdates' | 'updates'>) {
  const state = shallowRef<DesktopUpdateState | null>(null)
  const details = shallowRef<DesktopUpdateCheckResult | null>(null)
  const pendingCheck = shallowRef<number | null>(null)
  const checking = computed(() => pendingCheck.value !== null || !!state.value?.checking)
  const requestFailed = shallowRef(false)
  const checkFailure = computed<DesktopUpdateCheckFailure | null>(() => state.value?.checkFailed || requestFailed.value ? state.value?.checkFailure ?? { kind: 'unknown' } : null)
  const available = computed(() => {
    const snapshot = state.value
    const result = snapshot?.result
    if (!result || !isDesktopVersionAllowed(result.latestVersion, snapshot.channel))
      return null
    const { delivery, installation } = snapshot
    const incomplete = installation?.version === result.latestVersion && installation.outcome === 'failed'
    const manual = delivery?.version === result.latestVersion && delivery.reason === 'installer-unavailable'
    const recovering = result.latestVersion === result.currentVersion && (incomplete || manual)
    return result.status === 'update_available' || recovering ? result : null
  })
  const hasLocalUpdate = computed(() => {
    const delivery = state.value?.delivery
    return !!delivery && delivery.version === available.value?.latestVersion && ['ready', 'downloading', 'verifying', 'installing'].includes(delivery.status)
  })
  let requestedMetadata = false
  let disposed = false
  let generation = 0
  const stop = app.updates.onChanged(apply)

  function apply(next: DesktopUpdateState) {
    const previous = state.value
    if (disposed || (previous && next.revision < previous.revision))
      return
    const channelChanged = previous && previous.channel !== next.channel
    const resultChanged = previous?.result?.latestVersion !== next.result?.latestVersion
    if (channelChanged || (previous?.result && !next.result))
      closeDetails()
    if (channelChanged || resultChanged || next.delivery?.reason !== 'metadata-required')
      requestedMetadata = false
    if (channelChanged || resultChanged || next.lastSuccessfulCheckAt !== previous?.lastSuccessfulCheckAt || (previous?.checking && !next.checking))
      requestFailed.value = false
    state.value = next
  }

  async function load() {
    const next = await app.updates.getState()
    apply(next)
  }

  async function acknowledge(input: DesktopUpdateAction) {
    const current = generation
    apply(await app.updates.acknowledge(input))
    if (current !== generation || (input.action !== 'ignore' && input.action !== 'snooze'))
      return
    if (state.value?.result?.latestVersion === input.version && (!details.value || details.value.latestVersion === input.version))
      closeDetails()
  }

  function markSeen(version: string) {
    return acknowledge({ action: 'seen', version })
  }

  function present(result: DesktopUpdateCheckResult, markAsSeen: boolean) {
    details.value = result
    if (markAsSeen && state.value?.notification?.attention === 'unseen')
      return markSeen(result.latestVersion).catch(() => {})
  }

  async function openDetails(markAsSeen = true) {
    const snapshot = state.value
    const result = snapshot?.result
    if (disposed || !result || !isDesktopVersionAllowed(result.latestVersion, snapshot.channel))
      return
    const current = ++generation
    const marking = present(result, markAsSeen)
    if (marking)
      await marking
    if (current !== generation || available.value?.latestVersion !== result.latestVersion || checking.value || checkFailure.value || requestedMetadata)
      return
    if (state.value?.delivery?.reason === 'metadata-required')
      await requestCheck(current)
  }

  async function checkOrOpen() {
    if (disposed)
      return
    if (!state.value) {
      const current = ++generation
      await load().catch(() => {})
      if (current !== generation)
        return
    }
    return hasLocalUpdate.value ? openDetails() : check()
  }

  async function check() {
    if (!disposed && pendingCheck.value === null)
      await requestCheck(++generation)
  }

  async function requestCheck(current: number) {
    const previousVersion = state.value?.result?.latestVersion
    pendingCheck.value = current
    if (state.value?.delivery?.reason === 'metadata-required')
      requestedMetadata = true
    try {
      const result = await app.checkForUpdates()
      if (current !== generation || (state.value && !isDesktopVersionAllowed(result.latestVersion, state.value.channel)))
        return
      requestFailed.value = false
      // 已打开的弹窗保留原版本和操作目标，由用户选择是否切换到新版本。
      const latest = state.value?.result
      const target = latest && latest.latestVersion !== previousVersion ? latest : result
      if (!details.value || details.value.latestVersion === target.latestVersion)
        details.value = target
    }
    catch (error) {
      if (current !== generation)
        return
      requestFailed.value = true
      if (details.value)
        return
      if (!available.value)
        throw error
      await present(available.value, true)
    }
    finally {
      if (pendingCheck.value === current)
        pendingCheck.value = null
    }
  }

  function closeDetails() {
    generation++
    pendingCheck.value = null
    details.value = null
  }

  function dispose() {
    disposed = true
    generation++
    stop()
  }

  return {
    state: readonly(state),
    details: readonly(details),
    available,
    hasLocalUpdate,
    checking,
    checkFailure,
    load,
    check,
    checkOrOpen,
    openDetails,
    closeDetails,
    markSeen,
    markReminded: (version: string) => acknowledge({ action: 'reminded', version }),
    markInstallationSeen: (version: string) => acknowledge({ action: 'installation-seen', version }),
    ignore: (version: string) => acknowledge({ action: 'ignore', version }),
    restore: (version: string) => acknowledge({ action: 'unignore', version }),
    snooze: (version: string, delay: '30-minutes' | 'tomorrow') => acknowledge({ action: 'snooze', version, delay }),
    cancelSnooze: (version: string) => acknowledge({ action: 'cancel-snooze', version }),
    takeReminder: app.updates.takeReminder,
    dispose,
  }
}

export function updateNotificationSource(updates: Pick<ReturnType<typeof useDesktopUpdates>, 'state' | 'markSeen'>) {
  return {
    owns: (item: DesktopNotification) => item.kind === 'app.update-available',
    items: () => updates.state.value?.notification ? [updates.state.value.notification] : [],
    markSeen: updates.markSeen,
  }
}
