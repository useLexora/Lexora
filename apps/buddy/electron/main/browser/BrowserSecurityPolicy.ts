import type { Certificate, DownloadItem, HandlerDetails, WebContents, WebPreferences, WebRequest, WindowOpenHandlerResponse } from 'electron'
import type { BrowserFailureReason } from '../../../shared/browser'
import type { DesktopBrowserErrorCode } from '../../../shared/browser/browserDesktopApi'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { BrowserCertificates } from './BrowserCertificates'
import type { BrowserPageDiagnostics } from './BrowserPageDiagnostics'
import type { BrowserPageInteractions } from './BrowserPageInteractions'
import { isIP } from 'node:net'
import { extname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { containsCanonicalPath } from '../../../platform/filesystem/filePaths'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { isFileDownload } from '../../../shared/network/networkAuthorization'
import { BrowserDebugger } from './BrowserDebugger'

export function browserPagePreferences(partition: string): WebPreferences {
  return {
    partition,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    devTools: true,
    backgroundThrottling: false,
  }
}

export type BrowserWindowRequest = (details: HandlerDetails) => WindowOpenHandlerResponse

export interface BrowserSecurityPage {
  id: number
  debugger: {
    attach: (protocolVersion?: string) => void
    detach: () => void
    isAttached: () => boolean
    sendCommand: (
      method: string,
      commandParams?: Record<string, unknown>,
    ) => Promise<unknown>
  }
  getURL: () => string
  loadURL: (url: string) => Promise<unknown>
  setWindowOpenHandler: (handler: BrowserWindowRequest) => void
  on: (event: 'certificate-error', listener: CertificateErrorListener) => unknown
  off: (event: 'certificate-error', listener: CertificateErrorListener) => unknown
}

export interface BrowserSecuritySession {
  off: (event: 'will-download', listener: DownloadListener) => unknown
  on: (event: 'will-download', listener: DownloadListener) => unknown
  setPermissionCheckHandler: (
    handler: null | (() => boolean),
  ) => void
  setPermissionRequestHandler: (
    handler: null | ((
      webContents: unknown,
      permission: unknown,
      callback: (allowed: boolean) => void,
    ) => void),
  ) => void
  webRequest: Pick<WebRequest, 'onBeforeRedirect' | 'onCompleted' | 'onErrorOccurred'> & {
    onHeadersReceived: (listener: HeadersReceivedListener | null) => void
    onBeforeRequest: {
      (listener: BeforeRequestListener | null): void
      (filter: { urls: string[] }, listener: BeforeRequestListener | null): void
    }
  }
}

export interface BrowserLocalFileGrant {
  entryPath: string
  rootPath: string
  entryOnly?: boolean
}

interface BrowserSecurityPolicyOptions {
  authorizeNetwork?: NetworkAuthorizer
  interactions?: BrowserPageInteractions
  connection?: BrowserDebugger
  diagnostics?: BrowserPageDiagnostics
  certificates?: BrowserCertificates
  adopted?: boolean
  onWindowOpen?: BrowserWindowRequest
  onDownload?: (item: DownloadItem) => boolean
  onPermissionDenied?: () => void
  onRequestBlocked?: (details: BrowserRequestDetails) => void
  page: BrowserSecurityPage
  session: BrowserSecuritySession
}

interface BrowserRequestDetails {
  id: number
  initiatorOrigin?: string
  resourceType: string
  url: string
  webContentsId?: number
  uploadData?: Array<{ file?: string, blobUUID?: string, bytes?: Uint8Array }>
}

interface DownloadEvent {
  preventDefault: () => void
}

type DownloadListener = (
  event: DownloadEvent,
  item: DownloadItem,
  webContents: unknown,
) => void

type CertificateErrorListener = (
  event: { preventDefault: () => void },
  url: string,
  error: string,
  certificate: Certificate,
  callback: (isTrusted: boolean) => void,
  isMainFrame: boolean,
) => void

type BeforeRequestListener = (
  details: BrowserRequestDetails & { method: string },
  callback: (response: { cancel: boolean }) => void,
) => void

type HeadersReceivedListener = (
  details: BrowserRequestDetails & { responseHeaders?: Record<string, string[]>, webContents?: Pick<WebContents, 'getType'> },
  callback: (response: { cancel: boolean }) => void,
) => void

interface BrowserSecurityRoute {
  interactions?: BrowserPageInteractions
  certificates?: BrowserCertificates
  diagnostics?: BrowserPageDiagnostics
  isActive: () => boolean
  authorizeDownload: (url: string) => Promise<void>
  download: (item: DownloadItem, source: unknown) => boolean
  isRequestAllowed: (details: BrowserRequestDetails) => Promise<boolean>
  onPermissionDenied: () => void
  onRequestBlocked: (details: BrowserRequestDetails) => void
}

const sessionSecurityCoordinators = new WeakMap<
  BrowserSecuritySession,
  BrowserSecuritySessionCoordinator
>()

class BrowserSecuritySessionCoordinator {
  readonly #beforeRequestListener: BeforeRequestListener
  readonly #downloadListener: DownloadListener
  readonly #routes = new Map<number, BrowserSecurityRoute>()
  readonly #session: BrowserSecuritySession

  constructor(session: BrowserSecuritySession) {
    this.#session = session
    this.#beforeRequestListener = (details, callback) => {
      const route = details.webContentsId === undefined ? undefined : this.#routes.get(details.webContentsId)
      if (!route?.isActive()) {
        callback({ cancel: true })
        return
      }
      route.diagnostics?.startRequest(details)
      void route.isRequestAllowed(details).then((allowed) => {
        const cancel = !allowed || !route.isActive()
        if (cancel)
          route.onRequestBlocked(details)
        if (!cancel && route.certificates) {
          route.certificates.beforeRequest(details.url, details.resourceType === 'mainFrame', trusted => callback({ cancel: !trusted || !route.isActive() }))
          return
        }
        callback({ cancel })
      }).catch(() => {
        route.onRequestBlocked(details)
        callback({ cancel: true })
      })
    }
    this.#session.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.startsWith('devtools://devtools/bundled/') && details.webContents?.getType() === 'remote') {
        callback({ cancel: false })
        return
      }
      const route = details.webContentsId === undefined ? undefined : this.#routes.get(details.webContentsId)
      if (!route?.isActive()) {
        callback({ cancel: true })
        return
      }
      const headers = new Headers()
      for (const [key, values] of Object.entries(details.responseHeaders ?? {}))
        headers.set(key, values.join(', '))
      const download = route.interactions?.agentDownload
      const candidate = download?.matches(details)
      if (!candidate && !isFileDownload(headers, details.resourceType)) {
        callback({ cancel: false })
        return
      }
      const approval = download && candidate
        ? download.authorizeResponse(details, route.authorizeDownload)
        : route.authorizeDownload(details.url)
      void approval.then(
        () => callback({ cancel: !route.isActive() }),
        () => {
          route.onRequestBlocked(details)
          callback({ cancel: true })
        },
      )
    })
    const diagnostics = (id?: number) => id === undefined ? undefined : this.#routes.get(id)?.diagnostics
    session.webRequest.onBeforeRedirect(({ webContentsId, id, statusCode, fromCache }) => {
      diagnostics(webContentsId)?.finishRequest(id, 'redirected', { status: statusCode, fromCache })
    })
    session.webRequest.onCompleted(({ webContentsId, id, statusCode, fromCache }) => {
      diagnostics(webContentsId)?.finishRequest(id, 'completed', { status: statusCode, fromCache })
    })
    session.webRequest.onErrorOccurred(({ webContentsId, id, error }) => {
      diagnostics(webContentsId)?.finishRequest(id, 'failed', { error: error.slice(0, 128) })
    })
    this.#downloadListener = (event, item, source) => {
      const route = this.#routes.get(readWebContentsId(source))
      let accepted = false
      try {
        accepted = !!route?.isActive() && route.download(item, source)
      }
      finally {
        if (!accepted)
          event.preventDefault()
      }
    }
    this.#session.setPermissionCheckHandler(() => false)
    this.#session.setPermissionRequestHandler((webContents, _permission, callback) => {
      callback(false)
      this.#routes.get(readWebContentsId(webContents))?.onPermissionDenied()
    })
    this.#session.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*'] },
      this.#beforeRequestListener,
    )
    this.#session.on('will-download', this.#downloadListener)
  }

  register(pageId: number, route: BrowserSecurityRoute): () => boolean {
    if (this.#routes.has(pageId))
      throw new Error(`Browser security route already exists: ${pageId}`)
    this.#routes.set(pageId, route)
    return () => {
      this.#routes.delete(pageId)
      if (this.#routes.size > 0)
        return false
      this.#session.setPermissionCheckHandler(null)
      this.#session.setPermissionRequestHandler(null)
      this.#session.webRequest.onBeforeRequest(null)
      this.#session.webRequest.onHeadersReceived(null)
      this.#session.webRequest.onBeforeRedirect(null)
      this.#session.webRequest.onCompleted(null)
      this.#session.webRequest.onErrorOccurred(null)
      this.#session.off('will-download', this.#downloadListener)
      return true
    }
  }
}

function registerBrowserSecurityRoute(
  session: BrowserSecuritySession,
  pageId: number,
  route: BrowserSecurityRoute,
): () => void {
  const coordinator = sessionSecurityCoordinators.get(session)
    ?? new BrowserSecuritySessionCoordinator(session)
  sessionSecurityCoordinators.set(session, coordinator)
  const unregister = coordinator.register(pageId, route)
  return () => {
    if (unregister())
      sessionSecurityCoordinators.delete(session)
  }
}

function readWebContentsId(value: unknown): number {
  if (
    typeof value === 'object'
    && value !== null
    && 'id' in value
    && typeof value.id === 'number'
  ) {
    return value.id
  }
  return -1
}

export class BrowserSecurityPolicyError extends Error {
  readonly code: DesktopBrowserErrorCode = 'BROWSER_NAVIGATION_BLOCKED'
  readonly reason: BrowserFailureReason

  constructor(reason: BrowserFailureReason, message: string) {
    super(message)
    this.name = 'BrowserSecurityPolicyError'
    this.reason = reason
  }
}

export class BrowserSecurityPolicy {
  readonly #authorizeNetwork: NetworkAuthorizer | undefined
  readonly #certificateErrorListener: CertificateErrorListener
  readonly #onPermissionDenied: () => void
  readonly #interactions?: BrowserPageInteractions
  readonly #onRequestBlocked: (details: BrowserRequestDetails) => void
  readonly #page: BrowserSecurityPage
  readonly #releaseSessionPolicy: () => void
  readonly #session: BrowserSecuritySession
  #disposed = false
  #quarantined = false
  #fileChooserGuardPromise: Promise<void> | null = null
  #localFileRoot: string | null = null
  readonly #adopted: boolean
  readonly #connection: BrowserDebugger
  readonly #ownsConnection: boolean

  constructor(options: BrowserSecurityPolicyOptions) {
    this.#authorizeNetwork = options.authorizeNetwork
    this.#interactions = options.interactions
    this.#onPermissionDenied = options.onPermissionDenied ?? (() => {})
    this.#onRequestBlocked = options.onRequestBlocked ?? (() => {})
    this.#page = options.page
    this.#adopted = !!options.adopted
    this.#connection = options.connection ?? new BrowserDebugger(options.page.debugger)
    this.#ownsConnection = !options.connection
    this.#session = options.session
    this.#releaseSessionPolicy = registerBrowserSecurityRoute(
      this.#session,
      this.#page.id,
      {
        certificates: options.certificates,
        diagnostics: options.diagnostics,
        interactions: options.interactions,
        isActive: () => !this.#disposed && !this.#quarantined,
        isRequestAllowed: details => this.#isRequestAllowed(details),
        authorizeDownload: async (url) => { await this.#authorizeNetwork?.(url, 'download') },
        download: (item, source) => source === this.#page && !!options.onDownload?.(item),
        onPermissionDenied: () => this.#onPermissionDenied(),
        onRequestBlocked: details => this.#onRequestBlocked(details),
      },
    )
    this.#certificateErrorListener = (event, url, error, certificate, callback, isMainFrame) => {
      if (this.#disposed || this.#quarantined || !options.certificates)
        return callback(false)
      options.certificates.onError(event, url, error, certificate, callback, isMainFrame)
    }
    this.#page.on('certificate-error', this.#certificateErrorListener)
    this.#page.setWindowOpenHandler((details) => {
      if (this.#disposed || this.#quarantined || !options.onWindowOpen)
        return { action: 'deny' }
      return options.onWindowOpen(details)
    })
  }

  async authorizeNavigation(rawUrl: string): Promise<string> {
    this.#assertActive()
    await this.prepareNavigation()
    const url = browserNavigationTarget(rawUrl)
    if (!url) {
      throw new BrowserSecurityPolicyError(
        'INVALID_TARGET',
        'Browser navigation target is invalid',
      )
    }

    this.#localFileRoot = null
    return url
  }

  async authorizeLocalFile({ entryPath, rootPath, entryOnly = false }: BrowserLocalFileGrant, purpose: 'open' | 'restore') {
    this.#assertActive()
    await this.prepareNavigation()
    let entry: string
    let root: string
    try {
      const [entryResolution, rootResolution] = await Promise.all([
        resolveFilePath(entryPath, 'existing'),
        resolveFilePath(rootPath, 'existing'),
      ])
      entry = entryResolution.canonicalPath
      root = rootResolution.canonicalPath
      const extension = extname(entry).toLowerCase()
      if (
        !entryResolution.isFile
        || (purpose === 'restore' && (entry !== entryPath || root !== rootPath))
        || !rootResolution.isDirectory
        || (extension !== '.html' && extension !== '.htm')
        || !containsCanonicalPath(root, entry)
      ) {
        throw new Error('invalid local file')
      }
    }
    catch {
      throw new BrowserSecurityPolicyError(
        'INVALID_TARGET',
        'Browser local file target is invalid',
      )
    }
    this.#assertActive()
    this.#localFileRoot = entryOnly ? entry : root
    return { entryPath: entry, rootPath: root, entryOnly, url: pathToFileURL(entry).toString() }
  }

  quarantine(): void {
    this.#quarantined = true
    this.#localFileRoot = null
  }

  dispose(): void {
    if (this.#disposed)
      return
    this.#disposed = true
    this.#releaseSessionPolicy()
    this.#page.off('certificate-error', this.#certificateErrorListener)
    if (this.#ownsConnection)
      this.#connection.dispose()
    this.#localFileRoot = null
  }

  #assertActive(): void {
    if (this.#disposed || this.#quarantined)
      throw new Error('Browser security policy is not active')
  }

  async prepareNavigation(): Promise<void> {
    if (!this.#fileChooserGuardPromise)
      this.#fileChooserGuardPromise = this.#installFileChooserGuard()
    try {
      await this.#fileChooserGuardPromise
    }
    catch {
      if (this.#ownsConnection)
        this.#connection.dispose()
      throw new BrowserSecurityPolicyError(
        'FILE_CHOOSER_GUARD_UNAVAILABLE',
        'Browser file chooser guard is unavailable',
      )
    }
  }

  async #installFileChooserGuard(): Promise<void> {
    if (!this.#adopted && !this.#page.getURL())
      await this.#page.loadURL('about:blank')
    this.#connection.ensureAttached()
    // 子页可能在首次提交后才响应 CDP，不能在 onBeforeRequest 中等待。
    await Promise.all([
      this.#connection.sendCommand('Page.enable'),
      this.#connection.sendCommand('Page.setInterceptFileChooserDialog', { cancel: true, enabled: true }),
    ])
  }

  async #isRequestAllowed(details: BrowserRequestDetails): Promise<boolean> {
    if (this.#disposed)
      return false
    const url = parseBrowserUrl(details.url, true)
    if (!url)
      return false

    if (url.protocol === 'blob:' || url.protocol === 'data:')
      return details.resourceType !== 'mainFrame'

    if (url.protocol === 'file:')
      return this.#isLocalFileAllowed(url)

    if (this.#localFileRoot !== null && details.resourceType !== 'mainFrame')
      return false

    const isWebRequest = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
    if (!isWebRequest || url.username || url.password)
      return false
    if (details.uploadData?.some(part => part.file !== undefined))
      return false
    const upload = details.uploadData?.some(part => (part.blobUUID && this.#interactions?.hasSelection)
      || (part.bytes && /^content-disposition:\s*form-data;[^\r\n]*\bfilename\*?\s*=/im.test(new TextDecoder().decode(part.bytes.subarray(0, 64 * 1024)))))
    if (upload) {
      if (!['http:', 'https:'].includes(url.protocol) || !await this.#interactions?.authorizeUpload(url, details.initiatorOrigin))
        return false
    }
    else {
      const access = async () => {
        await this.#authorizeNetwork?.(
          url.href,
          'access',
          undefined,
          details.resourceType === 'mainFrame' ? undefined : { subresource: true },
        )
      }
      const download = this.#interactions?.agentDownload
      if (download && !this.#authorizeNetwork)
        return false
      if (download)
        await download.access(details, access)
      else
        await access()
    }
    if (this.#disposed)
      return false
    if (details.resourceType === 'mainFrame')
      this.#localFileRoot = null
    return true
  }

  async #isLocalFileAllowed(url: URL): Promise<boolean> {
    if (!this.#localFileRoot)
      return false
    try {
      const path = await resolveFilePath(fileURLToPath(url), 'existing')
      return path.isFile && containsCanonicalPath(this.#localFileRoot, path.canonicalPath)
    }
    catch {
      return false
    }
  }
}

function isLoopbackUrl(url: URL): boolean {
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
    return false
  const hostname = normalizeHostname(url.hostname)
  if (hostname === 'localhost')
    return true
  return isIP(hostname) > 0 && isLoopbackIpAddress(hostname)
}

export function isLoopbackBrowserUrl(rawUrl: string): boolean {
  const url = parseBrowserUrl(rawUrl)
  return Boolean(url && isLoopbackUrl(url))
}

function isLoopbackIpAddress(rawAddress: string): boolean {
  const address = normalizeHostname(rawAddress)
  if (isIP(address) === 4)
    return address.startsWith('127.')
  if (isIP(address) !== 6)
    return false
  const mappedIpv4 = readMappedIpv4(address)
  return mappedIpv4 ? isLoopbackIpAddress(mappedIpv4) : address === '::1'
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

export function browserNavigationTarget(rawUrl: string): string | undefined {
  const url = parseBrowserUrl(rawUrl)
  return url && !url.username && !url.password ? url.href : undefined
}

function parseBrowserUrl(rawUrl: string, allowSubresourceSchemes = false): URL | null {
  try {
    const url = new URL(rawUrl)
    const allowedProtocols = allowSubresourceSchemes
      ? ['blob:', 'data:', 'file:', 'http:', 'https:', 'ws:', 'wss:']
      : ['http:', 'https:']
    return allowedProtocols.includes(url.protocol) ? url : null
  }
  catch {
    return null
  }
}

function readMappedIpv4(address: string): string | null {
  const dotted = address.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)?.[1]
  if (dotted)
    return dotted
  const hexadecimal = address.match(/^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/)
  if (!hexadecimal)
    return null
  const high = Number.parseInt(hexadecimal[1], 16)
  const low = Number.parseInt(hexadecimal[2], 16)
  return `${high >>> 8}.${high & 0xFF}.${low >>> 8}.${low & 0xFF}`
}
