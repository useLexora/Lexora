import type { PasswordChangeResult } from '@buddy-shared/browser/browserPasswords'

const messages = {
  'duplicate': 'desktop.browser.pwDuplicate',
  'expired': 'desktop.browser.pwExpired',
  'not-saved': 'desktop.browser.pwNotSaved',
  'unavailable': 'desktop.browser.pwError',
} as const

export function passwordError(result: Exclude<PasswordChangeResult, 'ok'>) {
  return messages[result]
}

export const passwordInputProps = {
  autocomplete: 'off',
  autocapitalize: 'off',
  autocorrect: 'off',
  spellcheck: false,
} as const
