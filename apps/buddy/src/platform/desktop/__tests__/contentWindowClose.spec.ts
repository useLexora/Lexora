// @vitest-environment jsdom
import { deferred } from '@buddy-tests/deferred'
import { afterEach, expect, it, vi } from 'vitest'
import { ContentWindows } from '../contentWindows'

const frames: HTMLIFrameElement[] = []
afterEach(() => {
  frames.splice(0).forEach(frame => frame.remove())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function fixture() {
  const frame = document.body.appendChild(document.createElement('iframe'))
  frames.push(frame)
  const child = frame.contentWindow!
  const host = new ContentWindows()
  const release = vi.fn(async () => {
    child.dispatchEvent(new Event('pagehide'))
  })
  vi.stubGlobal('lexoraDesktop', { contentWindows: { reserve: async () => 'native', release } })
  vi.spyOn(window, 'open').mockReturnValue(child)
  const entry = await host.open('task', 'Task', 'logical')
  const unexpected = vi.fn()
  host.onClosing(unexpected)
  return { host, entry, release, unexpected }
}

it('keeps the window on cancel, coalesces repeated close requests and releases only the approved shell on retry', async () => {
  const { host, entry, release, unexpected } = await fixture()
  const first = deferred<boolean>()
  host.onCloseRequest(() => undefined)
  const decide = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(true)
  host.onCloseRequest(decide)
  const result = host.requestClose(entry)
  expect(host.requestClose(entry)).toBe(result)
  first.resolve(false)
  expect(await result).toBe(false)
  expect([host.windows.value.length, release.mock.calls.length]).toEqual([1, 0])
  expect(await host.requestClose(entry)).toBe(true)
  expect(host.windows.value).toHaveLength(0)
  expect(release.mock.calls).toEqual([['native']])
  expect(decide).toHaveBeenCalledTimes(2)
  expect(unexpected).not.toHaveBeenCalled()
})

it('keeps an unclaimed request open and reports a lost document as recovery, not user approval', async () => {
  const { host, entry, release, unexpected } = await fixture()
  expect(await host.requestClose(entry)).toBe(false)
  entry.window.dispatchEvent(new Event('pagehide'))
  expect(host.windows.value).toHaveLength(0)
  expect(unexpected).toHaveBeenCalledWith(entry)
  expect(release).not.toHaveBeenCalled()
})
