import type { DownloadItem } from 'electron'
import type { BrowserDownload } from '../../../shared/browser/browserDownloads'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'

interface DownloadRecord {
  sessionId: string
  snapshot: BrowserDownload
  path?: string
  item?: DownloadItem
}

const historyLimit = 32

export class BrowserDownloads {
  readonly #records = new Map<string, DownloadRecord>()
  readonly #changed: () => void

  constructor(changed: () => void) {
    this.#changed = changed
  }

  start(sessionId: string, item: DownloadItem): void {
    const id = randomUUID()
    // Chromium owns destination selection. Never turn a page-supplied name into a path.
    item.setSaveDialogOptions({ properties: ['showOverwriteConfirmation'] })
    const snapshot: BrowserDownload = {
      id,
      filename: basename(item.getFilename()).slice(0, 512),
      receivedBytes: Math.max(0, item.getReceivedBytes()),
      totalBytes: Math.max(0, item.getTotalBytes()),
      status: 'progressing',
    }
    const record: DownloadRecord = { sessionId, item, snapshot }
    this.#records.set(id, record)
    let lastUpdate = 0
    const progress = () => {
      snapshot.receivedBytes = Math.max(0, item.getReceivedBytes())
      snapshot.totalBytes = Math.max(0, item.getTotalBytes())
    }
    const updated = () => {
      if (!this.#records.has(id) || Date.now() - lastUpdate < 200)
        return
      lastUpdate = Date.now()
      progress()
      this.#changed()
    }
    item.on('updated', updated)
    item.once('done', (_event, status) => {
      item.off('updated', updated)
      delete record.item
      if (!this.#records.has(id))
        return
      progress()
      snapshot.status = status
      const path = item.getSavePath()
      if (status === 'completed' && isAbsolute(path)) {
        record.path = path
        snapshot.filename = basename(path).slice(0, 512)
      }
      const finished = this.list(sessionId).filter(entry => entry.status !== 'progressing')
      for (const entry of finished.slice(historyLimit))
        this.#records.delete(entry.id)
      this.#changed()
    })
    this.#changed()
  }

  list(sessionId: string): BrowserDownload[] {
    return [...this.#records.values()].filter(record => record.sessionId === sessionId).reverse().map(record => ({ ...record.snapshot }))
  }

  act(sessionId: string, id: string, action: 'cancel' | 'reveal', show: (path: string) => void): boolean {
    const record = this.#records.get(id)
    if (!record || record.sessionId !== sessionId)
      return false
    if (action === 'cancel' && record.item) {
      record.item.cancel()
      return true
    }
    if (action === 'reveal' && record.path) {
      show(record.path)
      return true
    }
    return false
  }

  release(sessionId: string): void {
    for (const [id, record] of this.#records) {
      if (record.sessionId === sessionId)
        this.#records.delete(id)
    }
  }
}
