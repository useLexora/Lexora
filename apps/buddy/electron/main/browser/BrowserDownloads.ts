import type { DownloadItem } from 'electron'
import type { BrowserDownload, BrowserDownloadAction } from '../../../shared/browser/browserDownloads'
import type { BrowserPreferences } from '../../../shared/browser/browserPreferences'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { isUnfinishedDownload } from '../../../shared/browser/browserDownloads'
import { DEFAULT_BROWSER_PREFERENCES } from '../../../shared/browser/browserPreferences'
import { prepareBrowserDownload } from './browserDownloadDestination'
import { browserNavigationTarget } from './BrowserSecurityPolicy'

interface DownloadRecord {
  sessionId: string
  snapshot: BrowserDownload
  path?: string
  url?: string
  item?: DownloadItem
}

interface DownloadOptions {
  preferences: () => Pick<BrowserPreferences, 'downloadDirectory' | 'askDownloadLocation' | 'notifyDownloadComplete'>
  changed: (completedFilename?: string) => void
}

const historyLimit = 32

export class BrowserDownloads {
  readonly #records = new Map<string, DownloadRecord>()
  readonly #options: DownloadOptions

  constructor(options: DownloadOptions = { preferences: () => DEFAULT_BROWSER_PREFERENCES, changed: () => {} }) {
    this.#options = options
  }

  get directory() {
    return this.#options.preferences().downloadDirectory
  }

  start(sessionId: string, item: DownloadItem): void {
    const preferences = this.#options.preferences()
    prepareBrowserDownload(item, preferences.downloadDirectory, preferences.askDownloadLocation)
    const id = randomUUID()
    const url = browserNavigationTarget(item.getURLChain()[0] ?? item.getURL())
    const snapshot: BrowserDownload = {
      id,
      filename: basename(item.getFilename()).slice(0, 512),
      receivedBytes: Math.max(0, item.getReceivedBytes()),
      totalBytes: Math.max(0, item.getTotalBytes()),
      status: 'progressing',
      hasLink: !!url,
    }
    const record: DownloadRecord = { sessionId, item, snapshot, url }
    this.#records.set(id, record)
    let lastUpdate = 0
    const updated = () => {
      if (!this.#records.has(id) || (item.isPaused() === (snapshot.status === 'paused') && Date.now() - lastUpdate < 200))
        return
      lastUpdate = Date.now()
      snapshot.receivedBytes = Math.max(0, item.getReceivedBytes())
      snapshot.totalBytes = Math.max(0, item.getTotalBytes())
      snapshot.status = item.isPaused() ? 'paused' : 'progressing'
      snapshot.bytesPerSecond = item.isPaused() ? 0 : Math.max(0, item.getCurrentBytesPerSecond())
      this.#options.changed()
    }
    item.on('updated', updated)
    item.once('done', (_event, status) => {
      item.off('updated', updated)
      delete record.item
      if (!this.#records.has(id))
        return
      snapshot.receivedBytes = Math.max(0, item.getReceivedBytes())
      snapshot.totalBytes = Math.max(0, item.getTotalBytes())
      delete snapshot.bytesPerSecond
      snapshot.status = status
      const path = item.getSavePath()
      if (status === 'completed' && isAbsolute(path)) {
        record.path = path
        snapshot.filename = basename(path).slice(0, 512)
      }
      const finished = this.list(sessionId).filter(entry => !isUnfinishedDownload(entry))
      for (const entry of finished.slice(historyLimit))
        this.#records.delete(entry.id)
      this.#options.changed(record.path && this.#options.preferences().notifyDownloadComplete ? snapshot.filename : undefined)
    })
    this.#options.changed()
  }

  list(sessionId: string): BrowserDownload[] {
    return [...this.#records.values()].filter(record => record.sessionId === sessionId).reverse().map(record => ({ ...record.snapshot }))
  }

  act(sessionId: string, id: string, action: BrowserDownloadAction, useTarget: (target: string) => boolean | Promise<boolean>): boolean | Promise<boolean> {
    const record = this.#records.get(id)
    if (!record || record.sessionId !== sessionId)
      return false
    const { snapshot, item, url, path } = record
    switch (action) {
      case 'cancel':
        if (!item)
          return false
        item.cancel()
        return true
      case 'pause':
      case 'resume':
        if (!item || item.isPaused() !== (action === 'resume'))
          return false
        item[action]()
        if (record.item) {
          snapshot.status = item.isPaused() ? 'paused' : 'progressing'
          delete snapshot.bytesPerSecond
          this.#options.changed()
        }
        return true
      case 'remove':
        if (item)
          return false
        this.#records.delete(id)
        this.#options.changed()
        return true
      case 'retry':
        return !!url && (snapshot.status === 'interrupted' || snapshot.status === 'cancelled') && useTarget(url)
      case 'copy-link':
        return !!url && useTarget(url)
      case 'open':
      case 'reveal':
      case 'copy-path':
        return !!path && useTarget(path)
    }
  }

  clear(sessionId: string): void {
    for (const [id, record] of this.#records) {
      if (record.sessionId === sessionId && !record.item)
        this.#records.delete(id)
    }
    this.#options.changed()
  }

  release(sessionId: string): void {
    for (const [id, record] of this.#records) {
      if (record.sessionId === sessionId)
        this.#records.delete(id)
    }
  }
}
