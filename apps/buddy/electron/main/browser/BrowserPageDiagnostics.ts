import type { WebContentsConsoleMessageEventParams } from 'electron'
import type { BrowserDiagnosticMode, BrowserInspectionMode, BrowserReadItem } from '../../../shared/browser/reading'
import type { BrowserDebugger } from './BrowserDebugger'
import { cdpDomCountersSchema, cdpHeapUsageSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl } from './browserPrivacy'

const MAX_ENTRIES = 200

type ConsoleItem = Extract<BrowserReadItem, { kind: 'console' }>
type NetworkItem = Extract<BrowserReadItem, { kind: 'network' }>

export class BrowserPageDiagnostics {
  readonly #console: ConsoleItem[] = []
  readonly #requests: { id: number, item: NetworkItem }[] = []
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
    if (request)
      request.item = { ...request.item, state, ...result, durationMs: Math.max(0, Date.now() - request.item.timestamp) }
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
    const items = entries.filter((item) => {
      if (!needle)
        return true
      const fields = item.kind === 'console'
        ? [item.level, item.message, item.source]
        : [item.method, item.url, item.resourceType, item.state, item.status, item.error]
      return fields.some(value => value !== undefined && String(value).toLowerCase().includes(needle))
    }).reverse()
    return { items, recordingSince, sourceTruncated: mode === 'console' ? this.#consoleTruncated : this.#networkTruncated }
  }
}
