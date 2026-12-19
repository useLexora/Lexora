import type { BrowserClearDataInput, BrowserClearDataResult, BrowserClearSiteDataInput, BrowserDataSummary, BrowserSiteData, BrowserSiteDataQuery } from '../../../shared/browser/browserData'
import type { BrowserHost } from './BrowserHost'
import type { BrowserOperationGuard } from './BrowserOperationGuard'
import { session } from 'electron'
import { clearBrowserData, clearBrowserSiteData, readBrowserDataSummary, readBrowserSiteData } from './browserData'
import { BROWSER_DEFAULT_PARTITION } from './BrowserHost'
import { BrowserHostError } from './BrowserHostError'

export class BrowserDataService {
  readonly #getHost: () => BrowserHost | null
  readonly #operations: BrowserOperationGuard

  constructor(getHost: () => BrowserHost | null, operations: BrowserOperationGuard) {
    this.#getHost = getHost
    this.#operations = operations
  }

  async getSummary(): Promise<BrowserDataSummary> {
    return readBrowserDataSummary(this.#sessions())
  }

  async listSiteData(input: BrowserSiteDataQuery): Promise<BrowserSiteData[]> {
    const partition = this.#sitePartition(input)
    const storage = session.fromPartition(partition)
    if (input.kind === 'page')
      return readBrowserSiteData(storage, [input.origin], new URL(input.origin).hostname)
    const host = this.#getHost()
    const origins: string[] = []
    for (const guest of host?.listGuests() ?? []) {
      if (guest.partition !== partition)
        continue
      const state = host?.getState(guest.sessionId)
      if (state?.profileMode === 'default' && state.security.origin && !state.pendingUrl && !state.error)
        origins.push(state.security.origin)
    }
    return readBrowserSiteData(storage, origins)
  }

  clearSiteData(input: BrowserClearSiteDataInput): Promise<BrowserClearDataResult> {
    return this.#maintain(async () => {
      const partition = this.#sitePartition(input)
      await clearBrowserSiteData(session.fromPartition(partition), input)
    })
  }

  clear(input: BrowserClearDataInput): Promise<BrowserClearDataResult> {
    return this.#maintain(async () => clearBrowserData(this.#sessions(), input))
  }

  async #maintain(operation: () => Promise<void>): Promise<BrowserClearDataResult> {
    try {
      await this.#operations.runMaintenance(async () => {
        if (this.#getHost()?.hasAgentControl())
          throw new BrowserHostError('BROWSER_IN_USE', 'Browser is controlled by an agent')
        await operation()
      })
      return { ok: true }
    }
    catch (error) {
      return { ok: false, code: error instanceof BrowserHostError && error.code === 'BROWSER_IN_USE' ? 'BROWSER_IN_USE' : 'BROWSER_CLEAR_FAILED' }
    }
  }

  #sitePartition(input: BrowserSiteDataQuery | BrowserClearSiteDataInput) {
    const partition = BROWSER_DEFAULT_PARTITION
    if (input.kind === 'page') {
      const host = this.#getHost()
      const state = host?.getState(input.sessionId)
      if (!state || state.profileMode !== 'default'
        || state.pageId !== input.pageId || state.security.origin !== input.origin || state.pendingUrl
        || state.error || state.status !== 'ready' || host?.getGuestDescriptor(input.sessionId).partition !== partition) {
        throw new Error('Browser page unavailable')
      }
    }
    return partition
  }

  #sessions() {
    const partitions = new Set([BROWSER_DEFAULT_PARTITION])
    for (const guest of this.#getHost()?.listGuests() ?? [])
      partitions.add(guest.partition)
    return [...partitions].map(partition => session.fromPartition(partition))
  }
}
