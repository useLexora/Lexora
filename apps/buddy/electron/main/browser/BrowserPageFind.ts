import type { Result, WebContents } from 'electron'
import type { BrowserFindInput, BrowserFindResult } from '../../../shared/browser/browserPageTools'

type FindPage = Pick<WebContents, 'findInPage' | 'stopFindInPage' | 'isDestroyed'>

export class BrowserPageFind {
  #documentVersion?: number
  #pending?: { id: number, resolve: (result: BrowserFindResult | null) => void }
  #text = ''
  #revision = 0

  get active() {
    return this.#documentVersion !== undefined
  }

  isCurrent(documentVersion: number) {
    return this.#documentVersion === documentVersion
  }

  start(documentVersion: number) {
    this.#documentVersion = documentVersion
  }

  found(result: Result): void {
    const pending = this.#pending
    if (!pending || pending.id !== result.requestId || !result.finalUpdate)
      return
    this.#pending = undefined
    pending.resolve({ active: Math.max(0, result.activeMatchOrdinal), matches: Math.max(0, result.matches) })
  }

  #cancel() {
    this.#pending?.resolve(null)
    this.#pending = undefined
    return ++this.#revision
  }

  stop(page: FindPage, keepOpen = false): void {
    this.#cancel()
    if (!keepOpen)
      this.#documentVersion = undefined
    if (!this.#text)
      return
    this.#text = ''
    if (!page.isDestroyed())
      page.stopFindInPage('clearSelection')
  }

  async search(page: FindPage, input: Extract<BrowserFindInput, { text: string }>, resume: () => Promise<void>): Promise<BrowserFindResult | null> {
    const revision = this.#cancel()
    await resume()
    if (revision !== this.#revision || !this.active || page.isDestroyed())
      return null
    const id = page.findInPage(input.text, {
      forward: input.action !== 'previous',
      findNext: input.action === 'search' || input.text !== this.#text,
    })
    this.#text = input.text
    return new Promise((resolve) => {
      this.#pending = { id, resolve }
    })
  }
}
