import type { DesktopUpdateCheckFailure, DesktopUpdateDeliveryState, DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyLocale } from '@/i18n/buddyMessages'
import { translateBuddy } from '@/i18n/buddyMessages'

const checkReasons = {
  'rate-limit': 'desktop.update.rateLimited',
  'network': 'desktop.update.networkUnavailable',
  'timeout': 'desktop.update.checkTimeout',
  'service': 'desktop.update.serviceUnavailable',
  'invalid-response': 'desktop.update.invalidResponse',
  'unknown': 'desktop.update.failed',
} as const

export function describeUpdateCheckFailure(failure: DesktopUpdateCheckFailure | null, language: BuddyLocale, previous = false) {
  const check = translateBuddy(language, previous ? 'desktop.update.previousCheck' : 'desktop.update.currentCheck')
  if (failure?.kind === 'rate-limit' && failure.retryAt) {
    const now = new Date()
    const retry = new Date(failure.retryAt)
    if (retry > now) {
      const dateStyle = retry.toDateString() === now.toDateString() ? undefined : 'medium'
      const time = new Intl.DateTimeFormat(language, { dateStyle, timeStyle: 'medium' }).format(retry)
      return translateBuddy(language, 'desktop.update.rateLimitedUntil', { check, time })
    }
    if (retry <= now)
      return translateBuddy(language, 'desktop.update.rateLimitRetry', { check })
  }
  return translateBuddy(language, checkReasons[failure?.kind ?? 'unknown'], { check })
}

export function isInstallationUnconfirmed(installation?: DesktopUpdateInstallation) {
  return installation?.reason === 'package-manager' || installation?.reason === 'version-mismatch'
}

const installReasons = {
  'application-running': 'desktop.update.applicationRunning',
  'sandbox-busy': 'desktop.update.sandboxBusy',
  'exit-failed': 'desktop.update.exitFailed',
  'exit-timeout': 'desktop.update.exitTimeout',
  'package-manager': 'desktop.update.systemInstallFailed',
  'version-mismatch': 'desktop.update.versionMismatch',
  'preparation': 'desktop.update.preparationFailed',
  'unknown': 'desktop.update.installFailed',
} as const

export function describeInstallationFailure(installation: DesktopUpdateInstallation, language: BuddyLocale, context: 'check' | 'notice' | 'dialog', delivery?: DesktopUpdateDeliveryState) {
  const reason = translateBuddy(language, installReasons[installation.reason ?? 'unknown'])
  if (installation.reason === 'version-mismatch')
    return reason

  function nextStep() {
    if (context === 'check')
      return translateBuddy(language, 'desktop.update.checkAfterFailure')
    if (delivery?.version !== installation.version || delivery.mode === 'release')
      return
    if (delivery.status !== 'ready' && delivery.status !== 'available')
      return
    if (installation.reason === 'package-manager')
      return translateBuddy(language, delivery.status === 'ready' && delivery.mode === 'manual' ? 'desktop.update.manualIfOlder' : 'desktop.update.installIfOlder')
    if (delivery.status === 'available')
      return translateBuddy(language, 'desktop.update.downloadAfterFailure')
    if (delivery.mode === 'manual')
      return translateBuddy(language, 'desktop.update.manualAfterFailure')
    if (delivery.mode === 'restart') {
      if (context === 'notice')
        return translateBuddy(language, 'desktop.update.retryFromNotice')
      const action = translateBuddy(language, 'desktop.update.installUpdate')
      if (installation.reason === 'application-running')
        return translateBuddy(language, 'desktop.update.retryAfterExit', { action })
      if (installation.reason === 'sandbox-busy')
        return translateBuddy(language, 'desktop.update.retryAfterSandbox', { action })
      return translateBuddy(language, 'desktop.update.retryAfterFailure', { action })
    }
  }
  const action = nextStep()
  return action ? translateBuddy(language, 'desktop.update.installationNextStep', { reason, action }) : reason
}
