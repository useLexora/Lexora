import type { CodemodeOutputItem, CodemodeResult, CodemodeStoreWrites, CodemodeTool } from '@earendil-works/pi-codemode'
import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import type { CodemodeRuntimeOptions } from './codemodeExtension'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodemodeSandbox, parseCodemodeSource, renderToolSample } from '@earendil-works/pi-codemode'
import { discover, DISCOVERY_GLOBALS } from '@earendil-works/pi-codemode/discovery'
import { codemodeCatalog } from './codemodeCatalog'

const STORE_ENTRY = 'codemode-store'
interface Call {
  name: string
  id: string
  status: 'running' | 'ok' | 'error' | 'cancelled'
  durationMs?: number
  error?: string
}

function branchStore(ctx: ExtensionToolContext) {
  const values = new Map<string, unknown>()
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== STORE_ENTRY)
      continue
    const changes = entry.data as Partial<CodemodeStoreWrites> | undefined
    if (!Array.isArray(changes?.delete) || !changes.set || typeof changes.set !== 'object')
      continue
    for (const key of changes.delete)
      values.delete(key)
    for (const [key, value] of Object.entries(changes.set))
      values.set(key, value)
  }
  return Object.fromEntries(values)
}

async function formatOutput(items: CodemodeOutputItem[], limit: number, save?: (text: string) => string) {
  const images = items.filter(item => item.type === 'image')
  const lines: string[] = []
  const logs: string[] = []
  for (const item of items) {
    if (item.type === 'text')
      (item.console ? logs : lines).push(item.text)
  }
  const output = lines.map((line, i) => lines.length > 1 ? `==> text ${i + 1}/${lines.length} <==\n${line}` : line)
  if (logs.length)
    output.push(`<console_output>\n${logs.join('\n')}\n</console_output>`)
  let text = output.join('\n')
  let fullOutputPath: string | undefined
  const max = 4 * limit
  if (text.length > max) {
    let notice: string
    if (save) {
      notice = save(text)
    }
    else {
      const path = join(tmpdir(), `buddy-codemode-${randomUUID()}.txt`)
      try {
        await writeFile(path, text, { flag: 'wx', mode: 0o600 })
        fullOutputPath = path
        notice = `Full output: ${path}`
      }
      catch {
        notice = 'The full output could not be saved.'
      }
    }
    const half = Math.floor(max / 2)
    const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, '')
    const tail = text.slice(text.length - (max - half)).replace(/^[\uDC00-\uDFFF]/, '')
    text = `Warning: truncated output (original token count: ${Math.ceil(text.length / 4)})\n${head}…${tail}\n${notice}`
  }
  return { text, images, fullOutputPath }
}

// The worker owns the admission slot until its actual exit. The sandbox can
// finish earlier (timeout/abort), while a nested operation is still settling.
export async function runCodemode(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  options: CodemodeRuntimeOptions,
  id: string,
  source: string,
  signal: AbortSignal | undefined,
  update?: AgentToolUpdateCallback,
) {
  const start = performance.now()
  const { code, options: limits } = parseCodemodeSource(source)
  const grace = options.cleanupTimeoutMs ?? 1000
  if (!Number.isSafeInteger(grace) || grace < 1)
    throw new RangeError('cleanupTimeoutMs must be a positive integer')
  const save = options.beginManagedOutput?.()
  const calls: Call[] = []
  const cleanup = { worker: 'exited', toolCalls: 'completed' }
  const snapshot = () => calls.map(call => ({ ...call }))
  let running = true
  const publish = () => {
    if (running)
      update?.({ content: [], details: { calls: snapshot() } })
  }
  publish()
  const allowed = new Set(ctx.tools.map(tool => tool.name))
  const callable = pi.getAllTools().filter(tool => allowed.has(tool.name) && tool.exposure !== 'model-only')
  const catalog = codemodeCatalog(callable, true)
  const structured = new Set(callable.filter(tool => tool.outputSchema).map(tool => tool.name))
  const tools: CodemodeTool[] = catalog.tools.map(tool => ({
    name: tool.name,
    description: renderToolSample(tool),
    async execute(args, { signal: nestedSignal }) {
      const began = performance.now()
      const call: Call = { name: tool.name, id: `${id}/${calls.length + 1}`, status: 'running' }
      calls.push(call)
      publish()
      try {
        nestedSignal.throwIfAborted()
        const outcome = await ctx.executeTool(tool.name, args, { signal: nestedSignal })
        call.id = outcome.toolCall.id
        nestedSignal.throwIfAborted()
        call.status = outcome.isError ? 'error' : 'ok'
        const result = outcome.result
        if (result.structuredContent !== undefined && structured.has(tool.name))
          return result.structuredContent
        const text = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
        if (outcome.isError)
          throw new Error(text || `Tool "${tool.name}" failed`)
        return text
      }
      catch (error) {
        call.status = nestedSignal.aborted ? 'cancelled' : 'error'
        call.error = (error instanceof Error ? error.message : String(error)).slice(0, 256)
        throw error
      }
      finally {
        call.durationMs = performance.now() - began
        publish()
      }
    },
  }))
  let release: (() => void) | undefined
  try {
    release = await options.acquireWorker?.(id, signal)
  }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      isError: true,
      details: { calls, cleanup },
      content: [{ type: 'text' as const, text: `Script failed\nScript error:\n${signal?.aborted ? 'Script aborted: ' : ''}${reason}\nThe script did not start.` }],
    }
  }
  const drains: Promise<void>[] = []
  let sandbox: CodemodeSandbox | undefined
  let result: CodemodeResult
  try {
    sandbox = new CodemodeSandbox({
      tools,
      globals: DISCOVERY_GLOBALS.map(name => ({
        name,
        spread: true,
        execute: args => discover(catalog, name, Array.isArray(args) ? args : []),
      })),
      timeoutMs: limits.timeoutMs ?? Number.POSITIVE_INFINITY,
      memoryLimitBytes: 256 * 1024 * 1024,
      computeTimeoutMs: options.computeTimeoutMs,
      maxPendingToolCalls: options.maxPendingToolCalls,
      maxQueuedToolCalls: options.maxQueuedToolCalls,
      acquireWorker: () => {
        if (!running)
          throw new Error('Script already stopped')
        const reservation = release
        release = undefined
        return reservation ?? (() => {})
      },
      onWorkerStarted(exit) {
        cleanup.worker = 'pending'
        drains.push(exit.then(() => {
          cleanup.worker = 'exited'
        }))
      },
      onCleanup(done) {
        cleanup.toolCalls = 'pending'
        drains.push(done.then(() => {
          cleanup.toolCalls = 'completed'
        }))
      },
    })
    result = await sandbox.execute(code, { signal, store: branchStore(ctx) })
  }
  finally {
    running = false
    release?.()
    await sandbox?.close()
  }
  const drained = Promise.all(drains).then(() => {})
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([drained, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, grace)
    })])
  }
  finally {
    clearTimeout(timer)
  }
  const status = { ...cleanup }
  const incomplete = status.worker === 'pending' || status.toolCalls === 'pending'
  if (incomplete)
    options.onCleanupIncomplete?.(drained)
  const records = snapshot()
  for (const call of records) {
    if (call.status === 'running')
      call.status = 'cancelled'
  }
  const items = [...result.output]
  if (result.ok && !incomplete) {
    const writes = result.storeWrites
    if (Object.keys(writes.set).length || writes.delete.length)
      pi.appendEntry(STORE_ENTRY, writes)
    if (result.value !== undefined)
      items.push({ type: 'text', text: typeof result.value === 'string' ? result.value : JSON.stringify(result.value) })
  }
  const output = await formatOutput(items, limits.maxOutputTokens ?? 10_000, save)
  const isError = !result.ok || incomplete
  const elapsed = ((performance.now() - start) / 1000).toFixed(1)
  const lines = [`Script ${isError ? 'failed' : 'completed'}\nWall time ${elapsed} seconds\nOutput:\n${output.text}`]
  if (!result.ok) {
    const prefix = result.error.kind === 'timeout' ? 'Script timed out: ' : result.error.kind === 'aborted' ? 'Script aborted: ' : ''
    lines.push(`Script error:\n${prefix}${result.error.message}`)
  }
  if (incomplete)
    lines.push('Cleanup is incomplete. Nested effects or a worker may still be active.')
  if (isError && calls.length)
    lines.push('Inspect any completed actions before continuing and do not replay the entire script.')
  return {
    isError,
    details: { calls: records, cleanup: status, fullOutputPath: output.fullOutputPath },
    content: [{ type: 'text' as const, text: lines.join('\n') }, ...output.images],
  }
}
