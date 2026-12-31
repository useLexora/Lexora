import type { BuddyResourceQuote, BuddyViewQuote } from '../conversation/buddyUserContent'
import type { DesktopBrowserPageReference } from './browserDesktopApi'
import { z } from 'zod'
import { browserInstanceSchema, browserReferenceIdSchema, browserTabIdSchema } from './session'

const provider = 'builtin:browser-tab'
const targetSchema = z.object({
  browser: browserInstanceSchema,
  tabId: browserTabIdSchema,
  referenceId: browserReferenceIdSchema,
}).strict()

export function isBrowserTabQuote(quote: BuddyResourceQuote): quote is BuddyViewQuote & { source: { provider: typeof provider } } {
  return quote.source.kind === 'view' && quote.source.provider === provider
}

export function readBrowserTabTarget(quote: BuddyResourceQuote) {
  return isBrowserTabQuote(quote) ? targetSchema.safeParse(quote.source.target).data : undefined
}

export function createBrowserTabQuote(page: DesktopBrowserPageReference, title: string, text: string): BuddyViewQuote {
  const { capabilities: _, ...browser } = page.browser
  const target = targetSchema.parse({
    browser,
    tabId: page.tabId,
    referenceId: page.referenceId,
  })
  return { id: crypto.randomUUID(), text, source: { kind: 'view', provider, title, target } }
}
