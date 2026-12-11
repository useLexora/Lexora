import { expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { deferred } from '../../../../__tests__/deferred'
import { useBrowserPresentationLocations } from '../useBrowserPresentationLocations'

it('subscribes before loading and rejects snapshots older than a move or a return', async () => {
  const initial = deferred<string[]>()
  const moved = deferred<string[]>()
  const returned = deferred<string[]>()
  let changed: (() => void) | undefined
  const stop = vi.fn()
  const list = vi.fn(() => {
    expect(changed).toBeDefined()
    return initial.promise
  })
  const scope = effectScope()
  try {
    const locations = scope.run(() => useBrowserPresentationLocations({
      listDetachedSessions: list,
      movePresentation: vi.fn(),
      onPresentationLocationsChanged(listener) {
        changed = listener
        return stop
      },
    }, () => {}))!
    expect(locations.location('a')).toBe('loading')
    list.mockReturnValueOnce(moved.promise)
    changed!()
    moved.resolve(['a', 'b'])
    await vi.waitFor(() => expect(locations.location('a')).toBe('window'))
    list.mockReturnValueOnce(returned.promise)
    changed!()
    returned.resolve(['b'])
    await vi.waitFor(() => expect(locations.location('a')).toBe('main'))
    initial.resolve([])
    await initial.promise
    await Promise.resolve()
    expect(locations.location('b')).toBe('window')
  }
  finally {
    scope.stop()
  }
  expect(stop).toHaveBeenCalledOnce()
})

it('holds the session action until its authoritative location is known and fails closed on a read error', async () => {
  const ids = deferred<string[]>()
  const list = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce([]).mockReturnValueOnce(ids.promise)
  const movePresentation = vi.fn(async () => {})
  const scope = effectScope()
  try {
    const locations = scope.run(() => useBrowserPresentationLocations({ listDetachedSessions: list, movePresentation, onPresentationLocationsChanged: () => () => {} }, () => {}))!
    await vi.waitFor(() => expect(locations.location('a')).toBe('main'))
    const input = { sessionId: 'a', pageId: 'page-a', destination: 'window' as const }
    const moving = locations.move(input)
    expect(locations.isMoving('a')).toBe(true)
    await locations.move(input)
    ids.resolve(['a'])
    await moving
    expect(movePresentation.mock.calls).toEqual([[input]])
    expect(locations.location('a')).toBe('window')
    expect(locations.isMoving('a')).toBe(false)
    list.mockRejectedValueOnce(new Error('unavailable'))
    await locations.refresh()
    expect(locations.location('a')).toBe('error')
    await locations.move({ ...input, destination: 'main' })
    expect(movePresentation).toHaveBeenCalledTimes(1)
    list.mockResolvedValueOnce(['a'])
    await locations.refresh()
    expect(locations.location('a')).toBe('window')
  }
  finally {
    scope.stop()
  }
})
