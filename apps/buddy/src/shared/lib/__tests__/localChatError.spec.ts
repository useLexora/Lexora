import { formatLocalChatPublicError, parseLocalChatPublicError } from '@buddy-shared/runtime/localChatError'

import { describe, expect, it } from 'vitest'
import { translateBuddy } from '@/i18n/buddyI18n'
import { resolveLocalChatErrorMessage } from '../localChatError'

describe('desktopChatError', () => {
  it('preserves only valid recovery identifiers and remains compatible with older IPC errors', () => {
    const id = 'ab'.repeat(32)
    const rejected = { code: 'DRAFT_CONFLICT', retryable: false, disposition: 'not_applied' } as const
    const prefix = 'Error invoking remote method \'edit\': Error: '
    for (const recoveryId of [undefined, id, 'not-an-id', `${id}0`]) {
      const message = prefix + formatLocalChatPublicError({ ...rejected, recoveryId })
      expect(parseLocalChatPublicError(message)).toEqual(recoveryId === id ? { ...rejected, recoveryId } : rejected)
    }
    expect(parseLocalChatPublicError(`${prefix}LEXORA_LOCAL_CHAT_ERROR:DRAFT_CONFLICT:0`)).toEqual({ code: 'DRAFT_CONFLICT', retryable: false })
    expect(parseLocalChatPublicError(`${prefix}LEXORA_LOCAL_CHAT_ERROR:{"code":"DRAFT_CONFLICT","retryable":false,"disposition":"typo"}`)).toBeNull()
    expect(parseLocalChatPublicError(`${prefix}LEXORA_LOCAL_CHAT_ERROR:{`)).toBeNull()
    expect(parseLocalChatPublicError(formatLocalChatPublicError({ code: 'COMMAND_RESULT_UNKNOWN', retryable: false, recoveryId: id })))
      .toEqual({ code: 'COMMAND_RESULT_UNKNOWN', retryable: false, recoveryId: id })
  })

  it('maps an Electron error without exposing provider diagnostics', () => {
    const language = 'zh-CN'
    const secret = 'private-provider-diagnostic'
    const error = new Error(`Error invoking remote method 'lexora:buddy:providers:login': Error: ${formatLocalChatPublicError({
      code: 'AUTHENTICATION_REQUIRED',
      retryable: true,
    })}:${secret}`)

    const message = resolveLocalChatErrorMessage(error, language)

    expect(message).toBe(translateBuddy(language, 'desktop.error.authenticationRequired'))
    expect(message).not.toContain(secret)
  })
})
