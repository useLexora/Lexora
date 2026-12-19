import type { DownloadItem, SaveDialogOptions } from 'electron'
import { EventEmitter } from 'node:events'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it } from 'vitest'
import { BrowserDownloads } from '../BrowserDownloads'

function download(filename: string, url = 'https://example.test/file') {
  const events = new EventEmitter()
  let target = ''
  let dialog: SaveDialogOptions | undefined
  let paused = false
  const item = Object.assign(events, {
    getURL: () => url,
    getURLChain: () => [url],
    getFilename: () => filename,
    getTotalBytes: () => 500,
    getReceivedBytes: () => 50,
    getCurrentBytesPerSecond: () => 25,
    setSaveDialogOptions: (options: SaveDialogOptions) => { dialog = options },
    setSavePath: (path: string) => { target = path },
    getSavePath: () => target,
    pause: () => { paused = true },
    resume: () => { paused = false },
    isPaused: () => paused,
  })
  return { item: item as unknown as DownloadItem, dialog: () => dialog, path: () => target }
}

async function setup() {
  const directory = await createTemporaryDirectory('browser-downloads-')
  const preferences = { downloadDirectory: directory, askDownloadLocation: false, notifyDownloadComplete: true }
  const completed: string[] = []
  const downloads = new BrowserDownloads({ preferences: () => preferences, changed: (name) => {
    if (name)
      completed.push(name)
  } })
  return { downloads, directory, preferences, completed }
}

describe('browser downloads', () => {
  it('suggests the configured folder and falls back to a prompt for invalid destinations and unsafe names', async () => {
    const { directory, preferences, downloads } = await setup()
    const file = download('paper.pdf')
    preferences.askDownloadLocation = true
    downloads.start('tab', file.item)
    expect(file.dialog()).toEqual({ defaultPath: join(directory, 'paper.pdf'), properties: ['showOverwriteConfirmation'] })
    preferences.askDownloadLocation = false
    for (const name of ['../escape', 'x\\y', 'C:stream', '.env', 'NUL.txt', 'a\u202Etxt.exe']) {
      const unsafe = download(name)
      downloads.start('tab', unsafe.item)
      expect(unsafe.dialog()).toEqual({ properties: ['showOverwriteConfirmation'] })
      expect(unsafe.path()).toBe('')
    }
    preferences.downloadDirectory = join(directory, 'missing')
    const missing = download('file.txt')
    downloads.start('tab', missing.item)
    expect(missing.dialog()).toEqual({ properties: ['showOverwriteConfirmation'] })
    expect(await readdir(directory)).toEqual([])
  })

  it('reserves distinct files concurrently and only cleans up unused reservations, even after tab closure', async () => {
    const { directory, downloads } = await setup()
    const a = download('same.txt')
    const b = download('same.txt')
    downloads.start('tab', a.item)
    downloads.start('other', b.item)
    expect(a.path()).toBe(join(directory, 'same.txt'))
    expect(b.path()).toBe(join(directory, 'same (1).txt'))
    await writeFile(a.path(), 'user data')
    downloads.release('other')
    b.item.emit('done', {}, 'cancelled')
    a.item.emit('done', {}, 'interrupted')
    expect(await readdir(directory)).toEqual(['same.txt'])
    expect(await readFile(a.path(), 'utf8')).toBe('user data')
  })

  it('isolates link and file actions by session, protects paused items and respects notification preferences', async () => {
    const { downloads, completed, preferences, directory } = await setup()
    const a = download('sample.txt', 'https://example.test/source?temporary=1')
    const b = download('generated.txt', 'blob:https://example.test/generated')
    downloads.start('tab', a.item)
    downloads.start('other', b.item)
    const { id } = downloads.list('tab')[0]!
    const blob = downloads.list('other')[0]!
    const targets: string[] = []
    const collect = (value: string) => {
      targets.push(value)
      return true
    }
    a.item.emit('updated', {}, 'progressing')
    expect(downloads.list('tab')[0]).toMatchObject({ bytesPerSecond: 25, hasLink: true })
    expect(downloads.act('other', id, 'copy-link', collect)).toBe(false)
    expect(downloads.act('tab', id, 'copy-link', collect)).toBe(true)
    expect(downloads.act('tab', id, 'copy-path', collect)).toBe(false)
    expect(downloads.act('tab', id, 'pause', collect)).toBe(true)
    expect(downloads.act('tab', id, 'remove', collect)).toBe(false)
    downloads.clear('tab')
    expect(downloads.list('tab')[0]?.status).toBe('paused')
    expect(downloads.act('tab', id, 'resume', collect)).toBe(true)
    a.item.emit('done', {}, 'completed')
    preferences.notifyDownloadComplete = false
    b.item.emit('done', {}, 'completed')
    expect(completed).toEqual(['sample.txt'])
    expect(downloads.act('other', blob.id, 'copy-link', collect)).toBe(false)
    expect(downloads.act('other', blob.id, 'retry', collect)).toBe(false)
    expect(downloads.act('tab', id, 'copy-path', collect)).toBe(true)
    expect(targets).toEqual([a.item.getURL(), a.path()])
    expect(downloads.list('tab')).toEqual([{ id, filename: 'sample.txt', status: 'completed', hasLink: true, receivedBytes: 50, totalBytes: 500 }])
    expect(downloads.act('tab', id, 'remove', collect)).toBe(true)
    expect(downloads.list('tab')).toEqual([])
    expect(downloads.list('other')).toHaveLength(1)
    expect(await readdir(directory)).toContain('sample.txt')
  })
})
