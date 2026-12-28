import type { WebContentsConsoleMessageEventParams } from 'electron'
import type { BrowserDiagnosticMode, BrowserInspectionMode, BrowserReadItem } from '../../../shared/browser/reading'
import type { BrowserDebugger } from './BrowserDebugger'
import { cdpDomCountersSchema, cdpHeapUsageSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl } from './browserPrivacy'

const MAX_ENTRIES = 200

type ConsoleItem = Extract<BrowserReadItem, { kind: 'console' }>
type NetworkItem = Extract<BrowserReadItem, { kind: 'network' }>

function matchesDiagnostic(item: ConsoleItem | NetworkItem, needle: string) {
  const fields = item.kind === 'console'
    ? [item.level, item.message, item.source]
    : [item.method, item.url, item.resourceType, item.state, item.status, item.error]
  return fields.some(value => value !== undefined && String(value).toLowerCase().includes(needle))
}

export class BrowserPageDiagnostics {
  readonly #console: ConsoleItem[] = []
  readonly #requests: { id: number, item: NetworkItem, sequence?: number }[] = []
  #responseCursor = 0
  #cycleStart = 0
  #consoleTruncated = false
  #networkTruncated = false
  #since: number | null = null

  setRecording(enabled: boolean): void {
    if (enabled === (this.#since !== null))
      return
    this.reset(enabled)
  }

  reset(enabled = this.#since !== null): void {
    this.#console.length = 0
    this.#requests.length = 0
    this.#cycleStart = ++this.#responseCursor
    this.#consoleTruncated = false
    this.#networkTruncated = false
    this.#since = enabled ? Date.now() : null
  }

  log({ level, message, lineNumber, sourceId }: Pick<WebContentsConsoleMessageEventParams, 'level' | 'message' | 'lineNumber' | 'sourceId'>): void {
    if (this.#since === null)
      return
    this.#console.push({
      kind: 'console',
      timestamp: Date.now(),
      level,
      line: Math.max(0, lineNumber),
      message: redactBrowserDiagnosticText(message),
      ...(sourceId ? { source: redactBrowserDiagnosticUrl(sourceId) } : {}),
    })
    if (this.#console.length > MAX_ENTRIES) {
      this.#console.shift()
      this.#consoleTruncated = true
    }
  }

  startRequest({ id, method, resourceType, url }: { id: number, method: string, resourceType: string, url: string }): void {
    if (this.#since === null)
      return
    const item: NetworkItem = {
      kind: 'network',
      timestamp: Date.now(),
      method: method.slice(0, 32),
      resourceType: resourceType.slice(0, 32),
      url: redactBrowserDiagnosticUrl(url),
      state: 'pending',
    }
    this.#requests.push({ id, item })
    if (this.#requests.length > MAX_ENTRIES) {
      this.#requests.shift()
      this.#networkTruncated = true
    }
  }

  finishRequest(id: number, state: Exclude<NetworkItem['state'], 'pending'>, result: Pick<NetworkItem, 'status' | 'fromCache' | 'error'>): void {
    const request = this.#requests.findLast(entry => entry.id === id && entry.item.state === 'pending')
    if (!request)
      return
    const now = Date.now()
    const { status, fromCache, error } = result
    request.item = {
      ...request.item,
      state,
      ...(status !== undefined && { status }),
      ...(fromCache !== undefined && { fromCache }),
      ...(error && { error: /^net::[A-Z0-9_]{1,120}$/.test(error) ? error : '[redacted]' }),
      durationMs: Math.max(0, now - request.item.timestamp),
    }
    if (state === 'completed' && status && status >= 100 && status < 600 && /^https?:\/\//i.test(request.item.url))
      request.sequence = ++this.#responseCursor
  }

  get responseCursor(): number {
    return this.#responseCursor
  }

  hasResponse(pattern: string, cursor: number): boolean {
    const needle = pattern.trim().toLowerCase()
    if (!needle || this.#since === null || cursor < this.#cycleStart)
      return false
    return this.#requests.some(({ item, sequence }) => sequence !== undefined && sequence > cursor && matchesDiagnostic(item, needle))
  }

  get recordingSince(): number {
    if (this.#since === null)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Tab diagnostics require an active browser task')
    return this.#since
  }

  async capture(mode: Exclude<BrowserDiagnosticMode, BrowserInspectionMode>, filter: string | undefined, connection: BrowserDebugger) {
    const recordingSince = this.recordingSince
    if (mode === 'memory') {
      const [heap, dom] = await Promise.all([
        connection.sendCommand('Runtime.getHeapUsage').then(result => cdpHeapUsageSchema.parse(result)),
        connection.sendCommand('Memory.getDOMCounters').then(result => cdpDomCountersSchema.parse(result)),
      ])
      return {
        items: [{ kind: 'memory' as const, timestamp: Date.now(), jsHeapUsedBytes: heap.usedSize, jsHeapTotalBytes: heap.totalSize, ...dom }],
        sourceTruncated: false,
      }
    }
    const needle = filter?.trim().toLowerCase()
    const entries = mode === 'console' ? this.#console : this.#requests.map(entry => entry.item)
    const items = entries.filter(item => !needle || matchesDiagnostic(item, needle)).reverse()
    return { items, recordingSince, sourceTruncated: mode === 'console' ? this.#consoleTruncated : this.#networkTruncated }
  }
}
