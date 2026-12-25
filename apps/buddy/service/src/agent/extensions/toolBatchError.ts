import type { ToolBatchFailure } from '../contracts/session'

/** Only trusted execution boundaries may promote a tool error to a failed batch. */
export class ToolBatchError extends Error {
  readonly code: ToolBatchFailure

  constructor(code: ToolBatchFailure, options?: ErrorOptions) {
    super(code, options)
    this.code = code
  }
}
