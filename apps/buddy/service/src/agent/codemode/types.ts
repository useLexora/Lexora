export type CodemodeJsonSchema = Record<string, unknown> | boolean

export interface CodemodeTool {
  name: string
  description?: string
  inputSchema?: CodemodeJsonSchema
  outputSchema?: CodemodeJsonSchema
  spread?: boolean
  execute: (args: unknown, context: { signal: AbortSignal }) => unknown
}

export type CodemodeOutputItem
  = | { type: 'text', text: string, console?: true }
    | { type: 'image', data: string, mimeType: string }

export interface CodemodeStoreWrites {
  set: Record<string, unknown>
  delete: string[]
}

export type CodemodeResult
  = | { ok: true, output: CodemodeOutputItem[], value?: unknown, storeWrites: CodemodeStoreWrites }
    | { ok: false, output: CodemodeOutputItem[], error: { kind: 'script' | 'timeout' | 'aborted' | 'crash', message: string } }
