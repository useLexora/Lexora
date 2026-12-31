import { formatLocalChatPublicError, LocalChatCommandError, parseLocalChatPublicError, readLocalChatErrorCode } from '@buddy-shared/runtime/localChatError'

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

  it.each(['RESOURCE_UNAVAILABLE', 'ATTACHMENT_NOT_FOUND', 'PATH_NOT_FOUND'] as const)('keeps %s actionable through the desktop command and IPC boundaries', (code) => {
    const failure = new LocalChatCommandError(code, 'not_applied')
    expect(readLocalChatErrorCode(failure)).toBe(code)
    const ipc = new Error(`Error invoking remote method: ${formatLocalChatPublicError({ code: failure.code, retryable: false, disposition: failure.disposition })}`)
    expect(parseLocalChatPublicError(ipc.message)).toEqual({ code, retryable: false, disposition: 'not_applied' })
    expect(resolveLocalChatErrorMessage(ipc, 'zh-CN')).toMatch(/引用.*权限.*移除.*重新选择/)
    expect(resolveLocalChatErrorMessage(ipc, 'en-US')).toMatch(/reference.*access.*remove.*select it again/)
  })

  it.each(['zh-CN', 'en-US'] as const)('distinguishes workspace failure causes from a revoked directory grant in %s', (language) => {
    const codes = ['WORKSPACE_CONNECTION_FAILED', 'WORKSPACE_HOST_DISABLED', 'WORKSPACE_IDENTITY_CHANGED', 'WORKSPACE_DIRECTORY_UNAVAILABLE', 'WORKSPACE_RUNTIME_UNAVAILABLE', 'DIRECTORY_NOT_AUTHORIZED'] as const
    const messages = codes.map((code) => {
      const ipc = formatLocalChatPublicError({ code, retryable: false })
      expect(parseLocalChatPublicError(ipc)?.code).toBe(code)
      const message = resolveLocalChatErrorMessage(new Error(ipc), language)
      expect(message).not.toContain('desktop.error.')
      return message
    })
    expect(new Set(messages).size).toBe(codes.length)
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
