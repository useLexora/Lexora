import type { CodemodeOutputItem, CodemodeResult, CodemodeStoreWrites, CodemodeTool } from './types'
import { Buffer } from 'node:buffer'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import { launchCodemode } from './launch'
import { toCodemodeIdentifier } from './names'

// Match the native input frame limit. Bound the host independently of the VM
// heap because a script can repeatedly print or enqueue the same large string.
const MAX_BYTES = 128 * 1024 * 1024
const MAX_OUTPUT_ITEMS = 100_000
const call = z.object({
  type: z.literal('call'),
  id: z.uint32(),
  target: z.enum(['global', 'tool']),
  name: z.string(),
  args: z.string().optional(),
})
type Call = z.infer<typeof call>
const response = z.union([
  call,
  z.object({
    type: z.literal('output'),
    item: z.discriminatedUnion('type', [
      z.object({ type: z.literal('text'), text: z.string(), console: z.literal(true).optional() }),
      z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
    ]),
  }),
  z.object({ type: z.literal('done'), ok: z.literal(true), value: z.string().optional(), writes: z.string() }),
  z.object({ type: z.literal('done'), ok: z.literal(false), error: z.string() }),
  z.object({ type: z.enum(['timeout', 'crash']), message: z.string() }),
])
const writes = z.array(z.tuple([z.string(), z.string()]).or(z.tuple([z.string()])))

function storeWrites(encoded: string): CodemodeStoreWrites {
  const set = new Map<string, unknown>()
  const remove = new Set<string>()
  for (const [key, json] of writes.parse(JSON.parse(encoded))) {
    if (json === undefined) {
      set.delete(key)
      remove.add(key)
    }
    else {
      remove.delete(key)
      set.set(key, JSON.parse(json))
    }
  }
  return { set: Object.fromEntries(set), delete: [...remove] }
}

interface Options {
  code: string
  tools: CodemodeTool[]
  globals: CodemodeTool[]
  store: Record<string, unknown>
  signal?: AbortSignal
  timeoutMs: number
  memoryLimitBytes: number
  computeTimeoutMs?: number
  maxPendingToolCalls?: number
  maxQueuedToolCalls?: number
  onWorkerStarted: (exit: Promise<void>) => void
  onCleanup: (drained: Promise<void>) => void
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function executeCodemode(options: Options): Promise<CodemodeResult> {
  const { signal, timeoutMs, maxPendingToolCalls = 16, maxQueuedToolCalls = 128 } = options
  if (options.computeTimeoutMs !== undefined && (!Number.isSafeInteger(options.computeTimeoutMs) || options.computeTimeoutMs < 1))
    throw new RangeError('computeTimeoutMs must be a positive integer')
  const output: CodemodeOutputItem[] = []
  if (signal?.aborted)
    return Promise.resolve({ ok: false, output, error: { kind: 'aborted', message: message(signal.reason) } })
  if (!Number.isSafeInteger(maxPendingToolCalls) || maxPendingToolCalls < 1 || !Number.isSafeInteger(maxQueuedToolCalls) || maxQueuedToolCalls < 0)
    throw new RangeError('Invalid CodeMode tool concurrency limits')

  let worker: ReturnType<typeof launchCodemode>
  try {
    worker = launchCodemode()
  }
  catch (error) {
    return Promise.resolve({ ok: false, output, error: { kind: 'crash', message: message(error) } })
  }
  const { child, closed } = worker
  options.onWorkerStarted(closed)
  const drained = Promise.withResolvers<void>()
  options.onCleanup(drained.promise)
  const result = Promise.withResolvers<CodemodeResult>()
  const controller = new AbortController()
  const queue: Call[] = []
  let active = 0
  let queuedBytes = 0
  let outputBytes = 0
  let lastId = 0
  let timer: NodeJS.Timeout | undefined

  // A script result, the OS process closing, and the last nested tool
  // settling are three separate events. The session tracks all three.
  function finish(value: CodemodeResult) {
    if (controller.signal.aborted)
      return
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    queue.length = 0
    controller.abort()
    child.stdin.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    if (!active)
      drained.resolve()
    result.resolve(value)
  }
  function fail(error: unknown, kind: 'crash' | 'timeout' | 'aborted' | 'script' = 'crash') {
    finish({ ok: false, output, error: { kind, message: message(error) } })
  }
  function abort() {
    fail(signal?.reason, 'aborted')
  }
  function send(frame: object) {
    if (controller.signal.aborted)
      return
    const line = `${JSON.stringify(frame)}\n`
    if (Buffer.byteLength(line) + child.stdin.writableLength > MAX_BYTES)
      return fail('CodeMode input exceeds the frame limit')
    child.stdin.write(line)
  }

  async function dispatch(request: Call) {
    active++
    try {
      const catalog = request.target === 'tool' ? options.tools : options.globals
      const tool = catalog.find(tool => tool.name === request.name)
      if (!tool)
        throw new Error(`Unknown CodeMode tool: ${request.name}`)
      const args = request.args === undefined ? undefined : JSON.parse(request.args)
      const value = await tool.execute(args, { signal: controller.signal })
      if (!controller.signal.aborted)
        send({ type: 'result', id: request.id, ok: true, payload: JSON.stringify(value) })
    }
    catch (error) {
      send({ type: 'result', id: request.id, ok: false, payload: message(error) })
    }
    finally {
      active--
      const next = queue.shift()
      if (next) {
        queuedBytes -= Buffer.byteLength(next.args ?? '')
        void dispatch(next)
      }
      else if (!active && controller.signal.aborted) {
        drained.resolve()
      }
    }
  }

  function receive(line: string) {
    const frame = response.parse(JSON.parse(line))
    switch (frame.type) {
      case 'call':
        if (frame.id <= lastId)
          return fail('Invalid CodeMode call sequence')
        lastId = frame.id
        if (active < maxPendingToolCalls)
          return void dispatch(frame)
        queuedBytes += Buffer.byteLength(frame.args ?? '')
        if (queue.length >= maxQueuedToolCalls || queuedBytes > MAX_BYTES)
          return fail('Too many queued tool calls')
        queue.push(frame)
        return
      case 'output':
        outputBytes += Buffer.byteLength(line)
        if (outputBytes > MAX_BYTES || output.length >= MAX_OUTPUT_ITEMS)
          return fail('CodeMode output limit exceeded')
        output.push(frame.item)
        return
      case 'done':
        if (!frame.ok)
          return fail(z.object({ message: z.string() }).parse(JSON.parse(frame.error)).message, 'script')
        return finish({
          ok: true,
          output,
          value: frame.value === undefined ? undefined : JSON.parse(frame.value),
          storeWrites: storeWrites(frame.writes),
        })
      default:
        fail(frame.message, frame.type)
    }
  }

  child.once('error', error => fail(error))
  // An unawaited call can finish after the guest has already sent its
  // terminal frame and closed stdin. Drain stdout before reporting EOF.
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE')
      fail(error)
  })
  async function readResponses() {
    let partial = ''
    let partialBytes = 0
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      for (const [index, part] of (chunk as string).split('\n').entries()) {
        if (controller.signal.aborted)
          return
        if (index > 0) {
          const previous = lastId
          receive(partial)
          if (controller.signal.aborted)
            return
          // A pipe read may coalesce many calls. Give each admitted call
          // its own host turn, independent of how the OS split the bytes.
          if (lastId !== previous)
            await setImmediate()
          partial = ''
          partialBytes = 0
        }
        partialBytes += Buffer.byteLength(part)
        if (partialBytes > MAX_BYTES)
          return fail('CodeMode response exceeds the frame limit')
        partial += part
      }
    }
    fail('CodeMode worker exited without a result')
  }
  void readResponses().catch(error => fail(error))
  signal?.addEventListener('abort', abort, { once: true })
  if (Number.isFinite(timeoutMs))
    timer = setTimeout(fail, timeoutMs, `Script exceeded its ${timeoutMs} ms deadline`, 'timeout')
  try {
    send({
      type: 'start',
      code: options.code,
      tools: options.tools.map(({ name, description }) => ({ name, description, jsName: toCodemodeIdentifier(name) })),
      globals: options.globals.map(({ name, spread }) => ({ name, spread })),
      store: Object.fromEntries(Object.entries(options.store).map(([key, value]) => [key, JSON.stringify(value)])),
      memoryLimitBytes: options.memoryLimitBytes,
      computeTimeoutMs: options.computeTimeoutMs,
    })
  }
  catch (error) {
    fail(error)
  }
  return result.promise
}
