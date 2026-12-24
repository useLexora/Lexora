import type { DownloadItem } from 'electron'
import type { BrowserFileTransfer } from '../../../shared/browser/browserFileTransfer'
import type { BrowserActionOutcome } from '../../../shared/browser/results'
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { BrowserHostError } from './BrowserHostError'
import { browserNavigationTarget } from './BrowserSecurityPolicy'

type Target = Extract<BrowserFileTransfer, { kind: 'download' }>
interface DownloadRequest {
  id: number
  initiatorOrigin?: string
  resourceType: string
  url: string
}

function denied() {
  return new BrowserHostError('BROWSER_PERMISSION_DENIED', 'Download was not authorized')
}

function checkDirectory(target: Target) {
  const { directory, device, inode } = target
  const current = lstatSync(directory, { bigint: true })
  if (!isAbsolute(directory) || realpathSync.native(directory) !== directory || !current.isDirectory()
    || !current.ino || String(current.dev) !== device || String(current.ino) !== inode) {
    throw denied()
  }
}

function stageDownload(target: Target) {
  checkDirectory(target)
  const root = mkdtempSync(join(target.directory, '.lexora-download-'))
  const directory = lstatSync(root, { bigint: true })
  const path = join(root, randomUUID())
  function check() {
    checkDirectory(target)
    const current = lstatSync(root, { bigint: true })
    if (!current.isDirectory() || current.ino !== directory.ino || current.dev !== directory.dev)
      throw denied()
  }
  check()
  return {
    path,
    publish(item: DownloadItem) {
      check()
      const stat = lstatSync(path)
      if (item.getSavePath() !== path || !stat.isFile() || stat.nlink !== 1 || stat.size !== item.getReceivedBytes())
        throw denied()
      const extension = extname(item.getFilename())
      const name = `download-${randomUUID()}${/^\.[a-z\d]{1,12}$/i.test(extension) ? extension : '.bin'}`
      const destination = join(target.directory, name)
      linkSync(path, destination)
      return { kind: 'downloaded' as const, path: destination, bytes: stat.size }
    },
    dispose() {
      try {
        check()
        rmSync(root, { force: true, recursive: true })
      }
      catch {}
    },
  }
}

export class BrowserDownloadsAgent {
  readonly #target: Target
  readonly #origin: string
  readonly #signal: AbortSignal
  readonly #assertCurrent: () => void
  readonly #requests = new Map<number, string>()
  readonly #approved = new Set<string>()
  readonly #result = Promise.withResolvers<Extract<BrowserActionOutcome, { kind: 'downloaded' }>>()
  #timer?: ReturnType<typeof setTimeout>
  #approvals = 0
  #armed = false
  #finished = false
  #item?: DownloadItem
  #stage?: ReturnType<typeof stageDownload>

  constructor(target: Target, origin: string, signal: AbortSignal, assertCurrent: () => void) {
    this.#target = target
    this.#origin = origin
    this.#signal = signal
    this.#assertCurrent = assertCurrent
  }

  async run(click: (arm: () => void) => Promise<unknown>) {
    this.#signal.throwIfAborted()
    this.#signal.addEventListener('abort', this.cancel, { once: true })
    try {
      const dispatch = async () => {
        await click(() => {
          this.#assertCurrent()
          if (this.#armed || this.#finished)
            throw denied()
          this.#armed = true
          this.#setTimeout()
        })
        if (!this.#armed)
          throw denied()
      }
      const [outcome] = await Promise.all([this.#result.promise, dispatch()])
      return outcome
    }
    finally {
      this.#signal.removeEventListener('abort', this.cancel)
      this.cancel()
    }
  }

  #setTimeout() {
    clearTimeout(this.#timer)
    if (!this.#finished && !this.#approvals) {
      this.#timer = setTimeout(() => this.#fail(new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Download did not complete',
        'WAIT_TIMEOUT',
      )), this.#item ? 120_000 : 15_000)
    }
  }

  async #authorize(authorize: () => Promise<void>) {
    this.#approvals++
    clearTimeout(this.#timer)
    try {
      await authorize()
      this.#assertCurrent()
      if (this.#finished)
        throw denied()
    }
    catch (error) {
      this.cancel()
      throw error
    }
    finally {
      this.#approvals--
      this.#setTimeout()
    }
  }

  async access(request: DownloadRequest, authorize: () => Promise<void>) {
    if (!this.#armed || this.#finished || this.#item || !Number.isSafeInteger(request.id) || request.initiatorOrigin !== this.#origin
      || !['mainFrame', 'other'].includes(request.resourceType) || this.#requests.size >= 16) {
      return authorize()
    }
    await this.#authorize(authorize)
    this.#requests.set(request.id, request.url)
  }

  matches(request: DownloadRequest) {
    return this.#armed && !this.#finished && !this.#item && request.initiatorOrigin === this.#origin
      && this.#requests.get(request.id) === request.url
  }

  async authorizeResponse(request: DownloadRequest, authorize: (url: string) => Promise<void>) {
    await this.#authorize(() => authorize(request.url))
    if (!this.matches(request))
      throw denied()
    this.#approved.add(request.url)
  }

  accept(item: DownloadItem): boolean {
    if (!this.#armed || this.#finished || this.#item)
      return false
    try {
      this.#assertCurrent()
      const url = item.getURL()
      const chain = item.getURLChain()
      const blob = url.startsWith(`blob:${this.#origin}/`) && URL.parse(url)?.origin === this.#origin
      const http = this.#approved.has(url) && chain.at(-1) === url && chain.every(entry => browserNavigationTarget(entry))
      if (item.getInitiatorOrigin() !== this.#origin || !(http || (blob && chain.length === 1 && chain[0] === url)))
        throw denied()
      const stage = this.#stage = stageDownload(this.#target)
      item.setSavePath(stage.path)
      this.#item = item
      this.#setTimeout()
      item.once('done', (_event, status) => {
        if (this.#finished)
          return
        this.#item = undefined
        try {
          this.#assertCurrent()
          if (status !== 'completed')
            throw denied()
          const receipt = stage.publish(item)
          this.#finished = true
          clearTimeout(this.#timer)
          stage.dispose()
          this.#result.resolve(receipt)
        }
        catch { this.cancel() }
      })
      return true
    }
    catch {
      this.cancel()
      return false
    }
  }

  readonly cancel = () => this.#fail(denied())

  #fail(error: BrowserHostError) {
    if (this.#finished)
      return
    this.#finished = true
    clearTimeout(this.#timer)
    try {
      this.#item?.cancel()
    }
    catch {}
    this.#stage?.dispose()
    this.#result.reject(error)
  }
}
