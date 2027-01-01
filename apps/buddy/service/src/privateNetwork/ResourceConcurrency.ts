import { BoundedSemaphore, QueueFullError } from '../../../shared/async/BoundedSemaphore'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../shared/privateNetwork/limits'
import { PrivateNetworkError } from '../../../shared/privateNetwork/pairing'

export class ResourceConcurrency {
  readonly #preparations = new BoundedSemaphore(limits.resourcePreparations, limits.resourceQueueSize)
  readonly #streams = new BoundedSemaphore(limits.resourceStreams, limits.resourceQueueSize)
  readonly #devices = new Map<string, BoundedSemaphore>()
  readonly #shutdown = new AbortController()

  close() {
    this.#shutdown.abort()
  }

  prepare<T>(work: (signal: AbortSignal) => Promise<T>) {
    return this.#run(this.#preparations, () => work(this.#shutdown.signal))
  }

  async transfer<T>(actorId: string, signal: AbortSignal, work: () => Promise<T>) {
    let device = this.#devices.get(actorId)
    if (!device) {
      device = new BoundedSemaphore(limits.resourceStreamsPerDevice, limits.resourceStreamsPerDevice)
      this.#devices.set(actorId, device)
    }
    try {
      return await this.#run(this.#streams, work, { device, signal })
    }
    finally {
      const { active, queued } = device.snapshot
      if (!active && !queued && this.#devices.get(actorId) === device)
        this.#devices.delete(actorId)
    }
  }

  async #run<T>(pool: BoundedSemaphore, work: () => Promise<T>, transfer?: { device: BoundedSemaphore, signal: AbortSignal }) {
    const signals = [this.#shutdown.signal, AbortSignal.timeout(limits.resourceQueueTimeoutMs)]
    if (transfer)
      signals.push(transfer.signal)
    const waiting = AbortSignal.any(signals)
    let releaseDevice: (() => void) | undefined
    let release: (() => void) | undefined
    try {
      try {
        if (transfer)
          releaseDevice = await transfer.device.acquire(waiting)
        release = await pool.acquire(waiting)
        waiting.throwIfAborted()
      }
      catch (error) {
        if (this.#shutdown.signal.aborted || transfer?.signal.aborted)
          throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
        if (waiting.aborted || error instanceof QueueFullError)
          throw new PrivateNetworkError('LIMIT_EXCEEDED')
        throw error
      }
      return await work()
    }
    finally {
      release?.()
      releaseDevice?.()
    }
  }
}
