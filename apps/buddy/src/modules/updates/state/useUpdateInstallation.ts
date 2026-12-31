import type { DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { Ref } from 'vue'
import type { DesktopUpdates } from '../contracts'
import { computed, nextTick, shallowRef, watch } from 'vue'

export function useUpdateInstallation(updates: DesktopUpdates, focused: Readonly<Ref<boolean>>, showingSteps: Readonly<Ref<boolean>>) {
  const notice = shallowRef<DesktopUpdateInstallation | null>(null)
  const installation = computed(() => updates.state.value?.installation)
  const identity = computed(() => {
    const result = installation.value
    return result && (result.outcome === 'failed' || result.reopenFailed) ? `${result.version}:${result.outcome}:${result.reason ?? ''}` : null
  })
  const failure = computed(() => {
    const result = installation.value
    if (result?.outcome === 'failed' && result.version === updates.available.value?.latestVersion && result.version === updates.details.value?.latestVersion)
      return result
    return undefined
  })
  const inline = computed(() => !!failure.value && !showingSteps.value && updates.state.value?.delivery?.status !== 'installing')
  const presented = shallowRef(false)
  const allowReminder = computed(() => {
    const state = updates.state.value
    return !notice.value && (!presented.value || !!state?.reminderDeferredUntil || state?.notification?.revision !== installation.value?.version)
  })

  function dismiss() {
    notice.value = null
  }

  const sources = [identity, () => installation.value?.unread, () => updates.state.value?.channel, focused, () => !!updates.details.value, inline] as const
  watch(sources, async ([key, unread, channel, visible, dialog, inDialog], [previous, wasUnread, previousChannel], onCleanup) => {
    if (key !== previous || (unread && !wasUnread)) {
      presented.value = false
      dismiss()
    }
    if (channel !== previousChannel || !visible || dialog)
      dismiss()
    const result = installation.value
    if (!key || !result || !unread || !visible || presented.value || (dialog && !inDialog))
      return
    if (!inDialog)
      notice.value = result
    let active = true
    onCleanup(() => {
      active = false
    })
    await nextTick()
    if (!active || !focused.value || identity.value !== key || !installation.value?.unread || channel !== updates.state.value?.channel)
      return
    if (inDialog ? !inline.value : !notice.value || updates.details.value)
      return
    presented.value = true
    await updates.markInstallationSeen(result.version).catch(() => {})
  }, { immediate: true })

  return { notice, failure, dismiss, allowReminder }
}
