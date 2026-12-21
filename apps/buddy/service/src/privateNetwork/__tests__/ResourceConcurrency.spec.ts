import { describe, expect, it } from 'vitest'
import { PRIVATE_NETWORK_LIMITS as limits } from '../../../../shared/privateNetwork/limits'
import { projectProductError } from '../../../../shared/productProtocol/errors'
import { ResourceConcurrency } from '../ResourceConcurrency'

function gate(capacity: number) {
  const full = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let entered = 0
  return {
    full: full.promise,
    release: release.resolve,
    hold: async () => {
      if (++entered === capacity)
        full.resolve()
      await release.promise
    },
  }
}

describe('resource admission', () => {
  it('admits eight preparations, bounds the backlog and cancels pending work on shutdown', async () => {
    const slots = new ResourceConcurrency()
    const busy = gate(8)
    const active = Array.from({ length: 8 }, () => slots.prepare(busy.hold))
    await busy.full
    const queued = Array.from({ length: limits.resourceQueueSize }, () => slots.prepare(async () => 'ran').catch(error => error.code))
    const overflow = await slots.prepare(async () => 'ran').catch(error => projectProductError(error).code)
    expect(overflow).toBe('LIMIT_EXCEEDED')
    slots.close()
    busy.release()
    await Promise.all(active)
    expect(new Set(await Promise.all(queued))).toEqual(new Set(['RESOURCE_UNAVAILABLE']))
  })

  it('lets another device pass a saturated device, drops a disconnected waiter and resumes the next one', async () => {
    const slots = new ResourceConcurrency()
    const busy = gate(8)
    const signal = new AbortController().signal
    const active = Array.from({ length: 8 }, () => slots.transfer('a', signal, busy.hold))
    await busy.full
    const disconnected = new AbortController()
    const waiting = slots.transfer('a', disconnected.signal, async () => 'ran')
    const order: string[] = []
    const next = slots.transfer('a', signal, async () => order.push('a'))
    await slots.transfer('b', signal, async () => order.push('b'))
    expect(order).toEqual(['b'])
    disconnected.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    busy.release()
    await Promise.all([...active, next])
    expect(order).toEqual(['b', 'a'])
  })

  it('limits transfers to 32 across devices without blocking preparations', async () => {
    const slots = new ResourceConcurrency()
    const busy = gate(32)
    const signal = new AbortController().signal
    const active = Array.from({ length: 32 }, (_, i) => slots.transfer(String(i % 4), signal, busy.hold))
    await busy.full
    const order: string[] = []
    const next = slots.transfer('fifth', signal, async () => order.push('transfer'))
    await slots.prepare(async () => order.push('prepare'))
    expect(order).toEqual(['prepare'])
    busy.release()
    await Promise.all([...active, next])
    expect(order).toEqual(['prepare', 'transfer'])
  })

  it('times out waiting without cancelling admitted work or leaking permits', async () => {
    const slots = new ResourceConcurrency()
    const busy = gate(8)
    const active = Array.from({ length: 8 }, () => slots.prepare(busy.hold))
    await busy.full
    await expect(slots.prepare(async () => 'ran')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    busy.release()
    await Promise.all(active)
    await expect(slots.prepare(async () => 'ready')).resolves.toBe('ready')
  })
})
