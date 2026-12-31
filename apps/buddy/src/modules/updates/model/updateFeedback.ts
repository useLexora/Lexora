import type { DesktopUpdateCheckFailure, DesktopUpdateDeliveryState, DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyMessages'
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
  const retry = failure?.kind === 'rate-limit' && failure.retryAt ? new Date(failure.retryAt) : null
  const reason = retry && retry.getTime() > Date.now()
    ? translateBuddy(language, 'desktop.update.rateLimitedUntil', { time: new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' }).format(retry) })
    : translateBuddy(language, checkReasons[failure?.kind ?? 'unknown'])
  return previous ? translateBuddy(language, 'desktop.update.cachedResultDescription', { reason }) : reason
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

export function describeInstallationFailure(installation: DesktopUpdateInstallation, language: BuddyLocale, matching: boolean, delivery?: DesktopUpdateDeliveryState) {
  const reason = translateBuddy(language, installReasons[installation.reason ?? 'unknown'])
  const current = delivery?.version === installation.version ? delivery : undefined
  function nextStep(): BuddyI18nKey {
    if (!matching)
      return 'desktop.update.checkAfterFailure'
    if (current?.status === 'verifying')
      return 'desktop.update.verifyingDescription'
    if (current?.status === 'downloading')
      return 'desktop.update.downloading'
    if (current?.status !== 'ready')
      return 'desktop.update.downloadAfterFailure'
    return current.mode === 'manual' ? 'desktop.update.manualAfterFailure' : 'desktop.update.retryAfterFailure'
  }
  return translateBuddy(language, 'desktop.update.installationNextStep', { reason, action: translateBuddy(language, nextStep()) })
}
