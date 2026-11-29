import { describe, expect, it } from 'vitest'
import { createCodemodeModelLimiter } from '../codemodeModelLimiter'

describe('codemode model limiter', () => {
  it('enforces the current limit, wakes queued callers when raised, and respects aborts', async () => {
    let limit = 2
    const limiter = createCodemodeModelLimiter(() => limit)
    const order: string[] = []

    await limiter.acquire()
    await limiter.acquire()

    const third = limiter.acquire().then(() => order.push('third'))
    const controller = new AbortController()
    const aborted = limiter.acquire(controller.signal)
    const fourth = limiter.acquire().then(() => order.push('fourth'))
    const fifth = limiter.acquire().then(() => order.push('fifth'))

    controller.abort(new Error('cancelled'))
    await expect(aborted).rejects.toThrow('cancelled')
    expect(order).toEqual([])

    // Raising the limit wakes waiting callers up to the new cap immediately.
    limit = 4
    limiter.drain()
    await Promise.all([third, fourth])
    expect(order).toEqual(['third', 'fourth'])

    // Lowering the limit holds the fifth caller until active drops below the new cap.
    limit = 2
    limiter.release() // active: 4 -> 3
    limiter.release() // active: 3 -> 2
    await Promise.resolve()
    expect(order).toEqual(['third', 'fourth'])

    limiter.release() // active: 2 -> 1 -> admits fifth (active: 2)
    await fifth
    expect(order).toEqual(['third', 'fourth', 'fifth'])
    limiter.release()
    limiter.release()
  })
})
