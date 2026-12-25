import type { Buffer } from 'node:buffer'
import type { NativeJournal } from './binding'
import type { NativeConversation, NativeEngine, NativeRun } from './engine'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isPromise } from 'node:util/types'
import { loadBinding } from './binding'
import { decodeDeltas } from './deltas'

type Handler = (method: string, params: any, interrupt: () => void) => unknown

interface Frame {
  events?: unknown[]
  call?: number
  method?: string
  params?: unknown
  error?: string
  value?: unknown
}

let shared: NativeEngine | undefined

function engine() {
  return shared ??= new (loadBinding().NativeEngine)()
}

export function openConversation(previous?: string) {
  return engine().openConversation(previous)
}

export function seedSession(key: string, journal: NativeJournal, bytes: number) {
  return engine().seed(key, journal.driver, bytes)
}

export function releaseSession(key: string) {
  shared?.release(key)
}

// A run has its own native callback queue. A tool may start a nested model
// request while its parent awaits a reply, so only ordered events are awaited.
export function runNative<T>(
  operation: string | NativeConversation,
  input: unknown,
  handle: Handler,
  signal?: AbortSignal,
  providerSignal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const scope = AsyncLocalStorage.snapshot()
    let task: NativeRun | undefined
    // A rejected session hook can travel through Rust's string-only error
    // channel. Keep the original exception (including class and cause) for
    // a terminal rejection. A subsequent callback means the loop recovered.
    let hookFailure: Error | undefined
    const cancel = () => task?.cancel()
    const interrupt = () => task?.interrupt()

    function finish(error?: Error, value?: unknown) {
      signal?.removeEventListener('abort', cancel)
      providerSignal?.removeEventListener('abort', interrupt)
      task = undefined
      if (error)
        reject(error)
      else
        resolve(value as T)
    }

    async function deliver(events: unknown[], method: string, params: unknown) {
      for (const event of events)
        await handle('event', event, interrupt)
      return handle(method, params, interrupt)
    }

    function failed(cause: unknown, call?: number) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      if (call !== undefined) {
        hookFailure = error
        task?.reply(call, 'null', error.message)
        return
      }
      task?.disconnect()
      finish(error)
    }

    function receive({ call, method, params, value, error, events }: Frame) {
      if (!task)
        return
      if (method === undefined) {
        finish(
          error === undefined ? undefined : hookFailure?.message === error ? hookFailure : new Error(error),
          value,
        )
        return
      }
      hookFailure = undefined
      const reply = (result: unknown) => {
        if (call !== undefined)
          task?.reply(call, result == null ? 'null' : JSON.stringify(result))
      }
      try {
        const result = events ? deliver(events, method, params) : handle(method, params, interrupt)
        if (isPromise(result))
          void result.then(reply).catch(cause => failed(cause, call))
        else
          reply(result)
      }
      catch (cause) {
        failed(cause, call)
      }
    }

    const notify = (frame: string | Buffer) => {
      try {
        scope(
          receive,
          typeof frame === 'string' ? JSON.parse(frame) : { method: 'deltas', params: decodeDeltas(frame) },
        )
      }
      catch (error) {
        failed(error)
      }
    }
    const payload = JSON.stringify(input)
    task = typeof operation === 'string' ? engine().start(operation, payload, notify) : operation.start(payload, notify)
    if (providerSignal?.aborted)
      interrupt()
    else
      providerSignal?.addEventListener('abort', interrupt, { once: true })
    if (signal?.aborted)
      cancel()
    else
      signal?.addEventListener('abort', cancel, { once: true })
  })
}
