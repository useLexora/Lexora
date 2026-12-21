import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { resolveLocalMedia } from '../localMedia'

let root: string
let cwd: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'local-media-')))
  cwd = join(root, 'workspace')
  await mkdir(cwd)
})
afterEach(async () => rm(root, { recursive: true, force: true }))

function load(filePaths: string[]) {
  return resolveLocalMedia({
    cwd,
    getGrants: id => id === 'call' ? [{ root: cwd, canonicalRoot: cwd, grantId: 'workspace', kind: 'workspace' }] : [],
  }, 'call', { filePaths })
}

it('checks grants, signatures, missing files and byte limits before returning media', async () => {
  await writeFile(join(root, 'outside.pdf'), '%PDF-1.7\n')
  await expect(load(['../outside.pdf'])).rejects.toThrow('PATH_OUTSIDE_GRANTED_DIRECTORY')
  await expect(load(['missing.pdf'])).rejects.toThrow('PATH_NOT_FOUND')
  await writeFile(join(cwd, 'invalid.pdf'), 'not a document')
  await expect(load(['invalid.pdf'])).rejects.toThrow('INVALID_DOCUMENT')
  await truncate(join(cwd, 'invalid.pdf'), 10 * 1024 * 1024 + 1)
  await expect(load(['invalid.pdf'])).rejects.toThrow('BOUNDED_FILE_OUTPUT_LIMIT')
})

it('preserves ordered audio and video bytes, exposing only basenames', async () => {
  const wav = Buffer.alloc(44)
  wav.write('RIFF')
  wav.write('WAVE', 8)
  const mp4 = Buffer.from('0000ftypisom')
  await writeFile(join(cwd, 'audio.WAV'), wav)
  await writeFile(join(cwd, 'video.mp4'), mp4)
  expect((await load([join(cwd, 'audio.WAV'), 'video.mp4'])).files).toEqual([
    { name: 'audio.WAV', mimeType: 'audio/wav', data: wav.toString('base64') },
    { name: 'video.mp4', mimeType: 'video/mp4', data: mp4.toString('base64') },
  ])
})
