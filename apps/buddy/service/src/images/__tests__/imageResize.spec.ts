import { Buffer } from 'node:buffer'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { expect, it } from 'vitest'
import { resizeImage } from '../imageResize'

it('applies JPEG EXIF quarter turns without interpolating border pixels', async () => {
  const image = new PhotonImage(Uint8Array.from([20, 50, 80, 110, 140, 180].flatMap(c => [c, c, c, 255])), 3, 2)
  const jpeg = image.get_bytes_jpeg(100)
  image.free()
  const original = PhotonImage.new_from_byteslice(jpeg)
  const pixels = original.get_raw_pixels()
  original.free()
  const app1 = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
  const bytes = Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)])
  const result = await resizeImage(bytes, 'image/jpeg')
  expect(result).toMatchObject({ width: 2, height: 3, mimeType: 'image/png' })
  const rotated = PhotonImage.new_from_byteslice(Buffer.from(result!.data, 'base64'))
  try {
    const expected = [3, 0, 4, 1, 5, 2].flatMap(i => [...pixels.slice(i * 4, i * 4 + 4)])
    expect([...rotated.get_raw_pixels()]).toEqual(expected)
  }
  finally {
    rotated.free()
  }
})

it('rejects malformed bytes and honors cancellation before starting a worker', async () => {
  const invalid = Uint8Array.of(1, 2, 3)
  await expect(resizeImage(invalid, 'image/png')).resolves.toBeNull()
  await expect(resizeImage(invalid, 'image/png', undefined, AbortSignal.abort())).rejects.toThrow()
})
