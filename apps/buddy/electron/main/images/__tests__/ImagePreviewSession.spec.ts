import { expect, it, vi } from 'vitest'
import { imageFileName, ImagePreviewSession } from '../ImagePreviewSession'

const src = 'lexora-attachment://preview/one'
const response = (data: string) => new Response(data, { headers: { 'content-type': 'image/jpeg' } })

it('keeps the exact opened bytes until release and invalidates the previous URL on selection change', async () => {
  const session = new ImagePreviewSession()
  const load = vi.fn().mockResolvedValueOnce(response('first')).mockResolvedValueOnce(response('second'))
  const first = await session.open('a', src, 'photo.jpeg', load)
  expect(first).toMatchObject({ name: 'photo.jpeg', mimeType: 'image/jpeg' })
  expect(await (await session.response(first.src)).text()).toBe('first')
  expect(await session.current('a').image.text()).toBe('first')
  expect(load).toHaveBeenCalledTimes(1)
  const second = await session.open('b', src, undefined, load)
  session.release('a')
  expect((await session.response(first.src)).status).toBe(404)
  expect(() => session.current('a')).toThrow()
  expect(await (await session.response(second.src)).text()).toBe('second')
  session.release('b')
  expect((await session.response(second.src)).status).toBe(404)
})

it('aborts a slow selection without letting it replace the latest result', async () => {
  const session = new ImagePreviewSession()
  const slow = Promise.withResolvers<Response>()
  const pending = session.open('a', src, undefined, () => slow.promise)
  await session.open('b', src, undefined, async () => response('second'))
  slow.resolve(response('first'))
  await expect(pending).rejects.toThrow()
  expect(await session.current('b').image.text()).toBe('second')
})

it.each(['file:///tmp/image', 'lexora-attachment://opened-image/a', 'lexora-artifact://media/x', 'http://example.org', 'lexora-file://user@media/'])('rejects %s before loading', async (url) => {
  const load = vi.fn()
  await expect(new ImagePreviewSession().open('a', url, undefined, load)).rejects.toThrow()
  expect(load).not.toHaveBeenCalled()
})

it.each([['text/html', '1'], ['audio/wav', '1'], ['image/png', '33554433'], ['image/png', '67108865']])('rejects %s with length %s', async (type, length) => {
  const session = new ImagePreviewSession()
  await expect(session.open('a', src, 'photo.jpg', async () => new Response('a', { headers: { 'content-type': type, 'content-length': length } }))).rejects.toThrow()
  expect(() => session.current('a')).toThrow()
})

it('uses a safe leaf and the actual image type for save suggestions', () => {
  expect(imageFileName('../path/to/test.png', 'image/webp')).toBe('test.webp')
  expect(imageFileName('dir\\CON.png', 'image/png')).toBe('_CON.png')
  expect(imageFileName('题图.GIF', 'image/gif')).toBe('题图.GIF')
  expect(imageFileName('', 'image/jpeg')).toBe('image.jpg')
})

it('rechecks access for file exports without reading the image body again', async () => {
  const session = new ImagePreviewSession()
  const load = vi.fn().mockResolvedValueOnce(response('first')).mockResolvedValueOnce(new Response(null, { status: 403 }))
  const first = await session.open('a', 'lexora-file://task-media/?path=photo.jpg', undefined, load)
  expect((await session.response(first.src, true)).status).toBe(403)
  expect(load.mock.calls[1]?.[2]).toBe('HEAD')
})
