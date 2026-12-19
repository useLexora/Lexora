import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import type { PreviewRequest } from './previewBridge'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { z } from 'zod'
import { runSupervisedShellProcess } from '../../../platform/process/supervisedShellProcess'
import program from './target.py?raw'

const MAX_BYTES = 8 * 1024 * 1024
const HEADER_BYTES = 1024
export const PREVIEW_SECONDS = 600
const identity = z.string().regex(/^[\da-f-]{36}:\d+$/)
const listening = z.object({ identity, port: z.int().min(1024).max(65535) }).strict()
const response = z.object({
  identity,
  status: z.int().min(200).max(599),
  type: z.string().regex(/^[\x20-\x7E]{1,256}$/),
}).strict()

interface Endpoint {
  port: number
  identity?: string
  key?: string
}

export function createLinuxPreviewTarget(options: {
  linux: Awaited<ReturnType<LinuxSessionWorkspace['shellTarget']>>
  cwd: string
  signal: AbortSignal
  assertCurrent: () => void
  revoke: (reason?: unknown) => void
}) {
  const { linux, cwd, assertCurrent, revoke, signal } = options
  const jobs = new Set<Promise<unknown>>()
  let uncertain = false

  async function authorize() {
    assertCurrent()
    const cancelled = Promise.withResolvers<void>()
    const subscription = addAbortListener(signal, () => cancelled.resolve())
    try {
      await Promise.race([linux.authorizeDispatch(), cancelled.promise])
    }
    catch (error) {
      revoke(error)
      throw error
    }
    finally {
      subscription[Symbol.dispose]()
    }
    assertCurrent()
  }

  function launch(request: object, cancellation: AbortSignal, seconds: number, onData: (data: Buffer) => void) {
    assertCurrent()
    const job = runSupervisedShellProcess({
      shell: '/usr/bin/python3',
      args: ['-I', '-S', '-B', '-u', '-'],
      commandTransport: 'stdin',
      command: program,
      cwd,
      environment: { LEXORA_PREVIEW: JSON.stringify({ ...request, limit: MAX_BYTES, seconds }) },
    }, {
      linux,
      signal: cancellation,
      timeout: seconds,
      onData,
      onDispatched: assertCurrent,
      async onSettlement(record) {
        if (record.settlement === 'unknown') {
          uncertain = true
          revoke()
        }
        if (record.launchState === 'prepared' || record.launchState === 'authorized')
          await authorize()
      },
    })
    jobs.add(job)
    const done = () => jobs.delete(job)
    void job.then(done, done)
    return job
  }

  function serve(): Promise<Endpoint> {
    const key = randomBytes(32).toString('hex')
    const ready = Promise.withResolvers<Endpoint>()
    let output = ''
    const service = launch({ action: 'serve', key, root: cwd }, signal, PREVIEW_SECONDS, (data) => {
      if (signal.aborted)
        return
      output += data.toString('ascii')
      try {
        if (output.length > HEADER_BYTES)
          throw new Error('PREVIEW_PROTOCOL_ERROR')
        if (output.endsWith('\n'))
          ready.resolve({ ...listening.parse(JSON.parse(output)), key })
      }
      catch {
        ready.reject(new Error('PREVIEW_PROTOCOL_ERROR'))
        revoke()
      }
    })
    const exited = (error: unknown) => {
      ready.reject(error)
      revoke(error)
    }
    void service.then(() => exited(new Error('PREVIEW_SERVICE_UNAVAILABLE: Verify the directory and /usr/bin/python3 on the Linux target.')), exited)
    return ready.promise
  }

  async function fetch(endpoint: Endpoint, request: PreviewRequest, client?: AbortSignal) {
    const cancellation = client ? AbortSignal.any([signal, client]) : signal
    const chunks: Buffer[] = []
    let size = 0
    const { exitCode } = await launch({ action: 'fetch', ...endpoint, ...request }, cancellation, 20, (data) => {
      size += data.length
      if (size > MAX_BYTES + HEADER_BYTES)
        revoke()
      else
        chunks.push(data)
    })
    cancellation.throwIfAborted()
    if (exitCode === 4)
      throw new Error('PREVIEW_RESPONSE_TOO_LARGE')
    if (exitCode !== 0)
      throw new Error('PREVIEW_TARGET_UNAVAILABLE: Verify a same-user 127.0.0.1 HTTP listener, /proc/net/tcp and /usr/bin/python3 on the Linux target.')
    const output = Buffer.concat(chunks, size)
    const split = output.indexOf(10)
    if (split < 0 || split >= HEADER_BYTES || output.length - split - 1 > MAX_BYTES)
      throw new Error('PREVIEW_PROTOCOL_ERROR')
    let metadata: z.infer<typeof response>
    try {
      metadata = response.parse(JSON.parse(output.toString('utf8', 0, split)))
    }
    catch {
      throw new Error('PREVIEW_PROTOCOL_ERROR')
    }
    if (endpoint.identity && endpoint.identity !== metadata.identity)
      throw new Error('PREVIEW_TARGET_CHANGED')
    await authorize()
    return { ...metadata, body: output.subarray(split + 1) }
  }

  return {
    async open(port?: number) {
      const endpoint = port === undefined ? await serve() : { port }
      const probe = await fetch(endpoint, { method: 'HEAD', path: '/', accept: 'text/html' })
      if (port === undefined && probe.status !== 200)
        throw new Error('PREVIEW_STATIC_INDEX_REQUIRED: Expected a regular index.html within the selected directory, at most 8 MiB.')
      if (probe.status >= 300 && probe.status < 400)
        throw new Error('PREVIEW_REDIRECT_UNSUPPORTED')
      const pinned = { ...endpoint, identity: probe.identity }
      return (request: PreviewRequest, client: AbortSignal) => fetch(pinned, request, client)
    },
    async drain() {
      await Promise.allSettled(jobs)
      if (uncertain)
        throw new Error('PREVIEW_RELEASE_UNCONFIRMED')
    },
  }
}
