import type { InputResourceErrorCode } from './runError'
import { AttachmentError } from '../attachments/AttachmentError'
import { SkillError } from '../skills/skillFiles'
import { BuddyAgentRunError, isInputResourceErrorCode } from './runError'

// Only the planner's checks on this input may issue this rejection, never actor/session setup.
export class RejectedRunInput extends BuddyAgentRunError {
  constructor(code: InputResourceErrorCode) {
    super(code)
    this.name = 'RejectedRunInput'
  }
}

// A public error code alone is not evidence that the input was rejected before execution.
export function isInputResourceFailure(error: unknown): boolean {
  return (error instanceof SkillError || error instanceof AttachmentError) && isInputResourceErrorCode(error.code)
}
