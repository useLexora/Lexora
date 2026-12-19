import type { DownloadItem } from 'electron'
import type { DesktopBrowserProfileMode } from '../../../shared/browser/browserDesktopApi'
import type { BrowserDownload, BrowserDownloadAction } from '../../../shared/browser/browserDownloads'
import type { BrowserPreferences } from '../../../shared/browser/browserPreferences'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { isUnfinishedDownload } from '../../../shared/browser/browserDownloads'
import { DEFAULT_BROWSER_PREFERENCES } from '../../../shared/browser/browserPreferences'
import { prepareBrowserDownload } from './browserDownloadDestination'
import { browserNavigationTarget } from './BrowserSecurityPolicy'

export interface BrowserDownloadContext {
  profileMode: DesktopBrowserProfileMode
  conversationId?: string
  pageUrl?: string
}

export interface BrowserDownloadCaller {
  sessionId?: string
  profileMode?: DesktopBrowserProfileMode
}

export interface BrowserDownloadRetryTarget {
  sessionId: string
  profileMode: DesktopBrowserProfileMode
}

export interface BrowserDownloadCompletion {
  filename?: string
  incognito: boolean
  path?: string
}

interface DownloadRecord {
  sessionId: string
  profileMode: DesktopBrowserProfileMode
  released?: boolean
  snapshot: BrowserDownload
  path?: string
  url?: string
  item?: DownloadItem
}

interface DownloadOptions {
  preferences: () => Pick<BrowserPreferences, 'downloadDirectory' | 'askDownloadLocation' | 'notifyDownloadComplete'>
  changed: (completed?: BrowserDownloadCompletion) => void
}

const historyLimit = 32

function resolveSourceOrigin(rawUrl?: string, pageUrl?: string): string | undefined {
  for (const candidate of [rawUrl, pageUrl]) {
    if (!candidate)
      continue
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        return parsed.origin
      if (parsed.protocol === 'blob:') {
        const inner = new URL(parsed.pathname)
        if (inner.protocol === 'http:' || inner.protocol === 'https:')
          return inner.origin
      }
    }
    catch {}
  }
  return undefined
}

function projectSessionSnapshot(snapshot: BrowserDownload): BrowserDownload {
  return {
    id: snapshot.id,
    filename: snapshot.filename,
    status: snapshot.status,
    receivedBytes: snapshot.receivedBytes,
    totalBytes: snapshot.totalBytes,
    ...(snapshot.bytesPerSecond !== undefined ? { bytesPerSecond: snapshot.bytesPerSecond } : {}),
    ...(snapshot.hasLink !== undefined ? { hasLink: snapshot.hasLink } : {}),
  }
}

export class BrowserDownloads {
  readonly #records = new Map<string, DownloadRecord>()
  readonly #incognitoSessions = new Set<string>()
  readonly #options: DownloadOptions

  constructor(options: DownloadOptions = { preferences: () => DEFAULT_BROWSER_PREFERENCES, changed: () => {} }) {
    this.#options = options
  }

  get directory() {
    return this.#options.preferences().downloadDirectory
  }

  start(sessionId: string, item: DownloadItem, context: BrowserDownloadContext = { profileMode: 'default' }): void {
    const preferences = this.#options.preferences()
    prepareBrowserDownload(item, preferences.downloadDirectory, preferences.askDownloadLocation)
    const id = randomUUID()
    const profileMode = context.profileMode
    if (profileMode === 'incognito')
      this.#incognitoSessions.add(sessionId)
    const url = browserNavigationTarget(item.getURLChain()[0] ?? item.getURL())
    const sourceOrigin = resolveSourceOrigin(url ?? item.getURL(), context.pageUrl)
    const snapshot: BrowserDownload = {
      id,
      filename: basename(item.getFilename()).slice(0, 512),
      receivedBytes: Math.max(0, item.getReceivedBytes()),
      totalBytes: Math.max(0, item.getTotalBytes()),
      status: 'progressing',
      hasLink: !!url,
      ...(sourceOrigin ? { sourceOrigin } : {}),
      ...(profileMode === 'default' && context.conversationId ? { conversationId: context.conversationId } : {}),
    }
    const record: DownloadRecord = {
      sessionId,
      profileMode,
      item,
      snapshot,
      url,
    }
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
      const finished = this.list(
        profileMode === 'incognito' ? { sessionId, profileMode: 'incognito' } : { profileMode: 'default' },
      ).filter(entry => !isUnfinishedDownload(entry))
      for (const entry of finished.slice(historyLimit))
        this.#records.delete(entry.id)
      const notify = record.path && this.#options.preferences().notifyDownloadComplete
      if (!notify) {
        this.#options.changed()
        return
      }
      if (profileMode === 'incognito') {
        this.#options.changed({ incognito: true })
        return
      }
      this.#options.changed({ incognito: false, filename: snapshot.filename, path: record.path })
    })
    this.#options.changed()
  }

  list(caller: string | BrowserDownloadCaller = {}): BrowserDownload[] {
    if (typeof caller === 'string') {
      return [...this.#records.values()]
        .filter(record => record.sessionId === caller && !record.released)
        .reverse()
        .map(record => projectSessionSnapshot(record.snapshot))
    }
    const isIncognito = caller.profileMode === 'incognito'
      || (caller.sessionId !== undefined && this.#incognitoSessions.has(caller.sessionId))
    if (isIncognito) {
      if (!caller.sessionId)
        return []
      return [...this.#records.values()]
        .filter(record => record.profileMode === 'incognito' && record.sessionId === caller.sessionId)
        .reverse()
        .map(record => ({ ...record.snapshot }))
    }
    return [...this.#records.values()]
      .filter(record => record.profileMode === 'default')
      .reverse()
      .map(record => ({ ...record.snapshot }))
  }

  act(
    caller: string | BrowserDownloadCaller,
    id: string,
    action: BrowserDownloadAction,
    useTarget: (target: string, record: BrowserDownloadRetryTarget) => boolean | Promise<boolean>,
  ): boolean | Promise<boolean> {
    const record = this.#records.get(id)
    if (!record)
      return false
    const sessionBound = typeof caller === 'string'
    if (sessionBound) {
      if (record.sessionId !== caller || record.released)
        return false
    }
    else {
      const callerIncognito = caller.profileMode === 'incognito'
        || (caller.sessionId !== undefined && this.#incognitoSessions.has(caller.sessionId))
      if (callerIncognito) {
        if (record.profileMode !== 'incognito' || record.sessionId !== caller.sessionId)
          return false
      }
      else if (record.profileMode !== 'default') {
        return false
      }
    }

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
        if (item || isUnfinishedDownload(snapshot))
          return false
        this.#records.delete(id)
        this.#options.changed()
        return true
      case 'retry': {
        if (!url || (snapshot.status !== 'interrupted' && snapshot.status !== 'cancelled'))
          return false
        return useTarget(url, {
          sessionId: record.sessionId,
          profileMode: record.profileMode,
        })
      }
      case 'copy-link':
        return !!url && useTarget(url, { sessionId: record.sessionId, profileMode: record.profileMode })
      case 'open':
      case 'reveal':
      case 'copy-path':
        if (isUnfinishedDownload(snapshot) || !path)
          return false
        return useTarget(path, { sessionId: record.sessionId, profileMode: record.profileMode })
    }
  }

  readCompletedRegularFile(id: string): { path: string, filename: string } | null {
    const record = this.#records.get(id)
    if (!record || record.profileMode !== 'default' || record.item || record.snapshot.status !== 'completed' || !record.path)
      return null
    return { path: record.path, filename: record.snapshot.filename }
  }

  clear(caller: string | BrowserDownloadCaller = {}): void {
    if (typeof caller === 'string') {
      for (const [id, record] of this.#records) {
        if (record.sessionId === caller && !record.released && !record.item && !isUnfinishedDownload(record.snapshot))
          this.#records.delete(id)
      }
      this.#options.changed()
      return
    }
    const isIncognito = caller.profileMode === 'incognito'
      || (caller.sessionId !== undefined && this.#incognitoSessions.has(caller.sessionId))
    if (isIncognito) {
      if (!caller.sessionId)
        return
      for (const [id, record] of this.#records) {
        if (record.profileMode === 'incognito' && record.sessionId === caller.sessionId && !record.item && !isUnfinishedDownload(record.snapshot))
          this.#records.delete(id)
      }
      this.#options.changed()
      return
    }
    for (const [id, record] of this.#records) {
      if (record.profileMode === 'default' && !record.item && !isUnfinishedDownload(record.snapshot))
        this.#records.delete(id)
    }
    this.#options.changed()
  }

  release(sessionId: string): void {
    let changed = false
    for (const [id, record] of this.#records) {
      if (record.sessionId !== sessionId)
        continue
      if (record.profileMode === 'incognito') {
        if (record.item) {
          try {
            record.item.cancel()
          }
          catch {}
        }
        this.#records.delete(id)
      }
      else if (!record.released || !record.snapshot.sessionClosed) {
        record.released = true
        record.snapshot.sessionClosed = true
        changed = true
      }
    }
    if (changed)
      this.#options.changed()
  }

  dispose(): void {
    for (const record of this.#records.values()) {
      if (record.item) {
        try {
          record.item.cancel()
        }
        catch {}
      }
    }
    this.#records.clear()
    this.#incognitoSessions.clear()
  }
}
