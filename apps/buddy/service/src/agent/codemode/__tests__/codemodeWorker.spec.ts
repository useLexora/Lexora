import { join } from 'node:path'
import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { executeCodemode } from '../worker'

type Options = Parameters<typeof executeCodemode>[0]

afterEach(() => vi.unstubAllEnvs())

async function run(code: string, options: Partial<Options> = {}) {
  const pending: Promise<void>[] = []
  const result = await executeCodemode({
    code,
    store: {},
    tools: [],
    globals: [],
    memoryLimitBytes: 16 * 1024 * 1024,
    timeoutMs: 5000,
    onWorkerStarted: exit => pending.push(exit),
    onCleanup: done => pending.push(done),
    ...options,
  })
  await Promise.all(pending)
  return result
}

it('preserves UTF-8 across pipe reads and commits branch store mutations only on success', async () => {
  const body = '你好🌍'.repeat(12_000)
  const store = { before: 12, body }
  const success = await run(`
    text(load('body'))
    store('after', load('before') + 1)
    store('before', undefined)
    store('__proto__', 'data')
    return load('after')
  `, { store })
  expect(success).toEqual({
    ok: true,
    value: 13,
    output: [{ type: 'text', text: body }],
    storeWrites: { set: { after: 13, ['__proto__']: 'data' }, delete: ['before'] },
  })
  const failed = await run('store("before", 0); text("partial"); throw new Error("failed")', { store })
  expect(failed).toEqual({
    ok: false,
    output: [{ type: 'text', text: 'partial' }],
    error: { kind: 'script', message: 'failed' },
  })
})

it('isolates globals across invocations and rejects host access', async () => {
  const result = await run('globalThis.marker = 123; return typeof process')
  expect(result).toMatchObject({ ok: true, value: 'undefined' })
  expect(await run('return [typeof marker, typeof require, typeof fetch, typeof Deno, typeof bridge]'))
    .toMatchObject({ ok: true, value: Array.from({ length: 5 }).fill('undefined') })
})

it('cancels a busy guest without waiting for the compute budget', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const running = run('await tools.ready(); for (;;) {}', {
    tools: [{ name: 'ready', execute: () => started.resolve() }],
    signal: controller.signal,
  })
  await started.promise
  controller.abort()
  expect(await running).toMatchObject({ ok: false, error: { kind: 'aborted' } })
})

it('does not start any guest when already aborted', async () => {
  const onWorkerStarted = vi.fn()
  const result = await run('return 1', { signal: AbortSignal.abort(), onWorkerStarted })
  expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } })
  expect(onWorkerStarted).not.toHaveBeenCalled()
})

it('fails closed on a missing executable and drains the process slot', async () => {
  vi.stubEnv('LEXORA_BUDDY_CODEMODE', join(process.cwd(), 'missing-lexora-test-worker'))
  const execute = vi.fn()
  const result = await run('await tools.write()', { tools: [{ name: 'write', execute }] })
  expect(result).toMatchObject({ ok: false, error: { kind: 'crash' } })
  expect(execute).not.toHaveBeenCalled()
})

it('rejects relative paths without falling back to PATH', async () => {
  vi.stubEnv('LEXORA_BUDDY_CODEMODE', 'lexora-buddy-codemode')
  const onWorkerStarted = vi.fn()
  expect(await run('return 1', { onWorkerStarted })).toMatchObject({ ok: false, error: { kind: 'crash' } })
  expect(onWorkerStarted).not.toHaveBeenCalled()
})
