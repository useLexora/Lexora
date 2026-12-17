import type { SessionToolResultWriter } from '../toolResults/SessionToolResults'
import { Buffer } from 'node:buffer'
import { truncateTail } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { MAX_TOOL_RESULT_BYTES, toolResultNotice } from '../toolResults/SessionToolResults'

export const shellOutputSchema = Type.Object({
  exit_code: Type.Union([Type.Integer(), Type.Null()]),
  output: Type.String(),
  truncated: Type.Boolean(),
  resultId: Type.Optional(Type.String()),
})

export class ShellOutput {
  readonly #maxBytes: number
  readonly #decoder = new TextDecoder()
  readonly #writer?: SessionToolResultWriter | null
  #bytes = 0
  #full = ''
  #tail = ''
  #clipped = false
  #lastUpdate = 0

  constructor(maxBytes: number, writer?: SessionToolResultWriter | null) {
    this.#maxBytes = maxBytes
    this.#writer = writer
  }

  get tail() { return this.#tail }

  append(data: Uint8Array, update?: (text: string) => void) {
    this.#append(this.#decoder.decode(data, { stream: true }))
    if (update && Date.now() - this.#lastUpdate >= 100) {
      update(truncateTail(this.#tail, { maxBytes: this.#maxBytes }).content)
      this.#lastUpdate = Date.now()
    }
  }

  #append(text: string) {
    this.#bytes += Buffer.byteLength(text)
    this.#full = this.#writer && this.#bytes <= MAX_TOOL_RESULT_BYTES ? this.#full + text : ''
    this.#tail += text
    if (this.#tail.length > 2 * this.#maxBytes) {
      this.#clipped = true
      this.#tail = this.#tail.slice(-this.#maxBytes)
    }
  }

  finish(dialect: 'powershell' | 'bash', exitCode: number | null, status: string) {
    this.#append(this.#decoder.decode())
    const tail = truncateTail(this.#tail, { maxBytes: this.#maxBytes })
    const truncated = this.#clipped || tail.truncated
    const result = truncated && this.#full ? this.#writer?.saveText(this.#full) : null
    const notice = result ? toolResultNotice([result]) : 'No complete result saved. Narrow the output or redirect it to a file in the execution environment.'
    const text = truncated ? `[Output truncated. Showing the tail.]\n${notice}\n${tail.content}` : tail.content
    return {
      content: [{ type: 'text' as const, text: `${status}\nOutput:\n${text}` }],
      details: { shell: { dialect }, truncated, ...result ? { result } : {} },
      structuredContent: { exit_code: exitCode, output: tail.content, truncated, ...result ? { resultId: result.resultId } : {} },
      isError: exitCode !== 0,
    }
  }
}
