import { describe, expect, it } from 'vitest'
import { AttachmentError } from '../../attachments/AttachmentError'
import { SkillError } from '../../skills/skillFiles'
import {
  BuddyAgentRunError,
  readStableRunErrorCode,
} from '../runError'
import { isInputResourceFailure } from '../runInputFailure'

describe('runError', () => {
  it('separates safe error projection from evidence of a rejected input', () => {
    for (const error of [new SkillError('SKILL_CHANGED'), new AttachmentError('ATTACHMENT_NOT_FOUND')]) {
      expect(readStableRunErrorCode(error)).toBe(error.code)
      expect(isInputResourceFailure(error)).toBe(true)
      expect(isInputResourceFailure({ code: error.code })).toBe(false)
    }
    for (const code of ['APPROVAL_REQUIRED', 'DIRECTORY_NOT_AUTHORIZED', 'WORKSPACE_DIRECTORY_UNAVAILABLE', 'WORKSPACE_IDENTITY_CHANGED', 'AUTHENTICATION_REQUIRED', 'SESSION_STORAGE_UNAVAILABLE', 'CREDENTIAL_STORE_FAILURE', 'COMMAND_RESULT_UNKNOWN']) {
      expect(readStableRunErrorCode({ code })).toBe(code)
      expect(isInputResourceFailure(new AttachmentError(code))).toBe(false)
    }
  })

  it('does not expose internal or arbitrary exception codes', () => {
    expect(readStableRunErrorCode(new BuddyAgentRunError('RUN_NOT_FOUND')))
      .toBe('AGENT_RUN_FAILED')
    expect(readStableRunErrorCode({ code: 'ECONNRESET' })).toBe('AGENT_RUN_FAILED')
    expect(readStableRunErrorCode({ code: 500 })).toBe('AGENT_RUN_FAILED')
    expect(readStableRunErrorCode(new Error('failed'))).toBe('AGENT_RUN_FAILED')
  })
})
