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
  let cancelled = false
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
    cancel: () => { cancelled = true },
    isCancelled: () => cancelled,
  })
  return { item: item as unknown as DownloadItem, dialog: () => dialog, path: () => target }
}

async function setup() {
  const directory = await createTemporaryDirectory('browser-downloads-')
  const preferences = { downloadDirectory: directory, askDownloadLocation: false, notifyDownloadComplete: true }
  const completions: Array<{ filename?: string, incognito: boolean, path?: string }> = []
  const downloads = new BrowserDownloads({
    preferences: () => preferences,
    changed: (completed) => {
      if (completed)
        completions.push(completed)
    },
  })
  return { downloads, directory, preferences, completions }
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

  it('reserves distinct files concurrently and keeps regular downloads after tab closure while cleaning unused reservations', async () => {
    const { directory, downloads } = await setup()
    const a = download('same.txt')
    const b = download('same.txt')
    downloads.start('tab', a.item, { profileMode: 'default', conversationId: 'conv-1', pageUrl: 'https://docs.example.test/index.html' })
    downloads.start('other', b.item, { profileMode: 'default', pageUrl: 'https://other.example.test/app' })
    expect(a.path()).toBe(join(directory, 'same.txt'))
    expect(b.path()).toBe(join(directory, 'same (1).txt'))
    await writeFile(a.path(), 'user data')
    downloads.release('other')
    b.item.emit('done', {}, 'cancelled')
    a.item.emit('done', {}, 'interrupted')
    expect(await readdir(directory)).toEqual(['same.txt'])
    expect(await readFile(a.path(), 'utf8')).toBe('user data')
    expect(downloads.list()).toHaveLength(2)
    expect(downloads.list().find(entry => entry.sessionClosed)).toMatchObject({
      filename: 'same.txt',
      status: 'cancelled',
      sessionClosed: true,
      sourceOrigin: 'https://example.test',
    })
  })

  it('unifies regular downloads across tabs, protects unfinished items and blocks private retries', async () => {
    const { downloads, completions, preferences, directory } = await setup()
    const a = download('sample.txt', 'https://example.test/source?temporary=1')
    const b = download('generated.txt', 'blob:https://app.example.test/generated')
    const work = download('report.pdf', 'https://work.example.test/report.pdf?token=secret')
    downloads.start('tab-a', a.item, { profileMode: 'default', conversationId: 'task-1' })
    downloads.start('tab-b', b.item, { profileMode: 'default' })
    downloads.start('tab-work', work.item, { profileMode: 'default' })

    const listFromOtherTab = downloads.list({ sessionId: 'tab-b', profileMode: 'default' })
    expect(listFromOtherTab).toHaveLength(3)
    const aRecord = listFromOtherTab.find(entry => entry.filename === 'sample.txt')!
    const bRecord = listFromOtherTab.find(entry => entry.filename === 'generated.txt')!
    const workRecord = listFromOtherTab.find(entry => entry.filename === 'report.pdf')!
    expect(aRecord.sourceOrigin).toBe('https://example.test')
    expect(aRecord.conversationId).toBe('task-1')
    expect(workRecord.sourceOrigin).toBe('https://work.example.test')

    const targets: string[] = []
    const collect = (value: string) => {
      targets.push(value)
      return true
    }
    a.item.emit('updated', {}, 'progressing')
    expect(downloads.list().find(e => e.id === aRecord.id)).toMatchObject({ bytesPerSecond: 25, hasLink: true })
    const tabB = { sessionId: 'tab-b', profileMode: 'default' as const }
    expect(downloads.act(tabB, aRecord.id, 'copy-link', collect)).toBe(true)
    expect(downloads.act(tabB, aRecord.id, 'copy-path', collect)).toBe(false)
    expect(downloads.act(tabB, aRecord.id, 'open', collect)).toBe(false)
    expect(downloads.act(tabB, aRecord.id, 'reveal', collect)).toBe(false)
    expect(downloads.readCompletedRegularFile(aRecord.id)).toBeNull()
    expect(downloads.act(tabB, aRecord.id, 'pause', collect)).toBe(true)
    expect(downloads.act(tabB, aRecord.id, 'remove', collect)).toBe(false)
    downloads.clear({ profileMode: 'default' })
    expect(downloads.list().find(e => e.id === aRecord.id)?.status).toBe('paused')
    expect(downloads.act(tabB, aRecord.id, 'resume', collect)).toBe(true)

    a.item.emit('done', {}, 'completed')
    work.item.emit('done', {}, 'interrupted')
    expect(downloads.readCompletedRegularFile(aRecord.id)).toEqual({ path: a.path(), filename: 'sample.txt' })
    expect(downloads.act({ sessionId: 'private', profileMode: 'incognito' }, workRecord.id, 'retry', collect)).toBe(false)
    expect(downloads.act(tabB, workRecord.id, 'retry', collect)).toBe(true)

    preferences.notifyDownloadComplete = false
    b.item.emit('done', {}, 'completed')
    expect(completions).toEqual([{ incognito: false, filename: 'sample.txt', path: a.path() }])
    expect(downloads.act(tabB, bRecord.id, 'copy-link', collect)).toBe(false)
    expect(downloads.act(tabB, bRecord.id, 'retry', collect)).toBe(false)
    expect(downloads.act(tabB, aRecord.id, 'copy-path', collect)).toBe(true)
    expect(targets).toEqual([a.item.getURL(), work.item.getURL(), a.path()])
    expect(downloads.act(tabB, aRecord.id, 'remove', collect)).toBe(true)
    expect(downloads.list().some(e => e.id === aRecord.id)).toBe(false)
    expect(await readdir(directory)).toContain('sample.txt')
  })

  it('strictly isolates incognito downloads per session, strips privacy details from notifications, and discards on close', async () => {
    const { downloads, completions } = await setup()
    const regular = download('public.txt', 'https://public.example.test/public.txt')
    const incOne = download('secret-1.pdf', 'https://private.example.test/secret-1.pdf')
    const incTwo = download('secret-2.pdf', 'https://private.example.test/secret-2.pdf')

    downloads.start('reg-1', regular.item, { profileMode: 'default', conversationId: 'task-public' })
    downloads.start('inc-1', incOne.item, { profileMode: 'incognito', conversationId: 'should-be-ignored' })
    downloads.start('inc-2', incTwo.item, { profileMode: 'incognito' })

    expect(downloads.list().map(d => d.filename)).toEqual(['public.txt'])
    expect(downloads.list({ sessionId: 'reg-1', profileMode: 'default' }).map(d => d.filename)).toEqual(['public.txt'])
    expect(downloads.list({ sessionId: 'inc-1', profileMode: 'incognito' }).map(d => d.filename)).toEqual(['secret-1.pdf'])
    expect(downloads.list({ sessionId: 'inc-1', profileMode: 'incognito' })[0]?.conversationId).toBeUndefined()
    expect(downloads.list({ sessionId: 'inc-2', profileMode: 'incognito' }).map(d => d.filename)).toEqual(['secret-2.pdf'])

    const incOneId = downloads.list({ sessionId: 'inc-1', profileMode: 'incognito' })[0]!.id
    const regId = downloads.list()[0]!.id
    expect(downloads.act({ sessionId: 'inc-2', profileMode: 'incognito' }, incOneId, 'copy-link', () => true)).toBe(false)
    expect(downloads.act({ sessionId: 'reg-1', profileMode: 'default' }, incOneId, 'copy-link', () => true)).toBe(false)
    expect(downloads.act({ sessionId: 'inc-1', profileMode: 'incognito' }, regId, 'copy-link', () => true)).toBe(false)

    incOne.item.emit('done', {}, 'completed')
    expect(completions).toEqual([{ incognito: true }])
    expect(downloads.readCompletedRegularFile(incOneId)).toBeNull()

    downloads.release('inc-1')
    expect(downloads.list({ sessionId: 'inc-1' })).toEqual([])
    expect(downloads.list({ sessionId: 'inc-2', profileMode: 'incognito' })).toHaveLength(1)
    expect(downloads.list()).toHaveLength(1)

    downloads.dispose()
    expect(downloads.list()).toEqual([])
    expect(downloads.list({ sessionId: 'inc-2', profileMode: 'incognito' })).toEqual([])
  })
})
