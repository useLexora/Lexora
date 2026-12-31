import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopSandboxLifecycle } from '../DesktopSandboxLifecycle'

const platform = vi.hoisted(() => ({ id: 'win32' }))
vi.mock('../../../../platform/currentPlatform', () => ({ currentPlatform: platform }))

afterEach(() => {
  platform.id = 'win32'
  vi.useRealTimers()
})

function fixture() {
  const errors: unknown[] = []
  const lifecycle = new DesktopSandboxLifecycle(error => errors.push(error))
  const host = {
    active: false,
    paused: false,
    prepared: 0,
    prepare() { this.prepared++ },
    async pause() { this.paused = true },
    resume() { this.paused = false },
    async dispose() {},
  }
  const unbind = lifecycle.bind(host)
  return { lifecycle, host, errors, unbind }
}

describe('desktop sandbox lifecycle', () => {
  it('declines a restart during elevated setup without interrupting setup or the current peer', async () => {
    const { lifecycle, host } = fixture()
    const setup = deferred<'ready'>()
    const installing = lifecycle.setup(() => setup.promise)
    expect(lifecycle.setup(async () => 'failed')).toBe(installing)
    expect(lifecycle.maintaining).toBe(true)
    await expect(lifecycle.pauseForRestart()).resolves.toBe('maintenance')
    expect(host.paused).toBe(false)
    setup.resolve('ready')
    await expect(installing).resolves.toBe('ready')
    expect(lifecycle.maintaining).toBe(false)
    expect(host.prepared).toBe(1)
  })

  it('stops new maintenance and probes until the current probe drains, then allows rollback', async () => {
    const { lifecycle, host } = fixture()
    const probe = deferred<'available'>()
    const check = lifecycle.check(() => probe.promise)
    expect(lifecycle.check(async () => 'unavailable')).toBe(check)
    const paused = lifecycle.pauseForRestart()
    expect(host.paused).toBe(true)
    await expect(lifecycle.check(async () => 'available')).resolves.toBe('unavailable')
    await expect(lifecycle.setup(async () => 'ready')).resolves.toBe('busy')
    expect(host.prepared).toBe(0)
    probe.resolve('available')
    const resume = await paused
    if (typeof resume !== 'function')
      throw new Error('The sandbox should have drained')
    expect(lifecycle.paused).toBe(true)
    resume()
    expect(host.paused).toBe(false)
    await expect(lifecycle.setup(async () => 'ready')).resolves.toBe('ready')
    await expect(lifecycle.check(async () => 'available')).resolves.toBe('available')
  })

  it('cancels an in-flight Windows probe, waits for release, and creates a fresh probe after rollback', async () => {
    const { lifecycle } = fixture()
    const released = deferred<void>()
    const cancelled = deferred<void>()
    const check = lifecycle.check(async (signal) => {
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
      await released.promise
      return 'unavailable'
    })
    const pause = lifecycle.pauseForRestart()
    await cancelled.promise
    expect(lifecycle.paused).toBe(true)
    released.resolve()
    await expect(check).resolves.toBe('unavailable')
    const resume = await pause
    if (typeof resume !== 'function')
      throw new Error('The sandbox should have drained')
    resume()
    await expect(lifecycle.check(async signal => signal.aborted ? 'unavailable' : 'available')).resolves.toBe('available')
  })

  it('cancels the restart at the cleanup deadline, retaining the unfinished probe for a retry', async () => {
    vi.useFakeTimers()
    const { lifecycle, host, errors } = fixture()
    const probe = deferred<'available'>()
    const check = lifecycle.check(() => probe.promise)
    const paused = lifecycle.pauseForRestart()
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(paused).resolves.toBe('cleanup')
    expect(errors).toEqual([new Error('SANDBOX_CLEANUP_TIMEOUT')])
    expect(host.paused).toBe(false)
    expect(lifecycle.check(async () => 'unavailable')).toBe(check)
    probe.resolve('available')
    await check
    await expect(lifecycle.pauseForRestart()).resolves.toBeTypeOf('function')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('awaits both unbound peers and late setup without scheduling any more native work during shutdown', async () => {
    const { lifecycle, host, unbind } = fixture()
    const setup = deferred<'ready'>()
    const dispose = deferred<void>()
    host.dispose = () => dispose.promise
    const ready = lifecycle.setup(() => setup.promise)
    lifecycle.beginStop()
    unbind()
    let stopped = false
    const cleanup = lifecycle.waitForCleanup().then(() => {
      stopped = true
    })
    setup.resolve('ready')
    await ready
    await expect(lifecycle.check(async () => 'available')).resolves.toBe('unavailable')
    expect(stopped).toBe(false)
    expect(host.prepared).toBe(0)
    dispose.resolve()
    await cleanup
    expect(stopped).toBe(true)
  })

  it('disposes a peer left bound after a failed service stop exactly once and reports failed cleanup', async () => {
    const { lifecycle, host, unbind } = fixture()
    const failure = new Error('peer cleanup failed')
    let releases = 0
    host.dispose = async () => {
      releases++
      throw failure
    }
    lifecycle.beginStop()
    await expect(lifecycle.waitForCleanup()).rejects.toMatchObject({ errors: [failure] })
    unbind()
    expect(releases).toBe(1)
  })

  it('bounds an ordinary Windows quit without cancelling an elevated setup', async () => {
    vi.useFakeTimers()
    const { lifecycle, errors, host } = fixture()
    const setup = deferred<'ready'>()
    const result = lifecycle.setup(() => setup.promise)
    lifecycle.beginStop()
    const cleanup = lifecycle.waitForCleanup()
    await vi.advanceTimersByTimeAsync(5_000)
    await cleanup
    expect(errors).toEqual([new Error('SANDBOX_CLEANUP_TIMEOUT')])
    setup.resolve('ready')
    await result
    expect(host.prepared).toBe(0)
  })

  it('does not add a Windows health-probe wait to other platforms', async () => {
    platform.id = 'linux'
    const { lifecycle } = fixture()
    const check = deferred<'available'>()
    const result = lifecycle.check(() => check.promise)
    lifecycle.beginStop()
    await lifecycle.waitForCleanup()
    check.resolve('available')
    await result
  })
})
