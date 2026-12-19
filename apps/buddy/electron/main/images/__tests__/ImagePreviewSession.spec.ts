import { expect, it, vi } from 'vitest'
import { imageFileName, ImagePreviewSession } from '../ImagePreviewSession'

const src = 'lexora-attachment://preview/one'
const response = (data: string) => new Response(data, { headers: { 'content-type': 'image/jpeg' } })

it('keeps the exact opened bytes until release and invalidates the previous URL on selection change', async () => {
  const session = new ImagePreviewSession()
  const load = vi.fn().mockResolvedValueOnce(response('first')).mockResolvedValueOnce(response('second'))
  const first = await session.open('a', src, 'photo.jpeg', load)
  expect(first).toMatchObject({ name: 'photo.jpeg', mimeType: 'image/jpeg' })
  expect(await session.response(first.src)!.text()).toBe('first')
  expect(await session.current('a').image.text()).toBe('first')
  expect(load).toHaveBeenCalledTimes(1)
  const second = await session.open('b', src, undefined, load)
  session.release('a')
  expect(session.response(first.src)).toBeUndefined()
  expect(() => session.current('a')).toThrow()
  expect(await session.response(second.src)!.text()).toBe('second')
  session.release('b')
  expect(session.response(second.src)).toBeUndefined()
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

it.each([['text/html', '1'], ['audio/wav', '1'], ['image/png', '2']])('rejects %s with length %s', async (type, length) => {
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

it('keeps the loaded file usable after revocation until the preview is closed', async () => {
  const session = new ImagePreviewSession()
  const load = vi.fn().mockResolvedValueOnce(response('first')).mockResolvedValue(new Response(null, { status: 403 }))
  const url = 'lexora-file://task-media/?path=photo.jpg'
  const first = await session.open('a', url, undefined, load)
  expect(await session.response(first.src)!.text()).toBe('first')
  expect(await session.current('a').image.text()).toBe('first')
  session.release('a')
  await expect(session.open('b', url, undefined, load)).rejects.toThrow()
  expect(session.response(first.src)).toBeUndefined()
})
