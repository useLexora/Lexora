import type { BrowserObservation, BrowserObservedElement, BrowserObserveParams, BrowserReadContent, BrowserReadParams } from '../../../../shared/browser'
import type { FirefoxDocument } from './firefoxDocument'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BROWSER_MAX_OBSERVATION_TEXT_BYTES, browserObservationSchema, browserReadContentSchema, getBrowserObservationTextByteLength } from '../../../../shared/browser'
import { browserReadSourceSchema } from '../../../../shared/browser/reading'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl } from '../browserPrivacy'
import { stale, unsupported } from '../runtime/BrowserExecution'
import { firefoxError } from './firefoxConnection'

const snapshot = z.object({
  elements: z.array(z.object({ role: z.enum(['button', 'link', 'heading', 'text']), name: z.string().max(1024) })).max(400),
  truncated: z.boolean(),
})

export function selectorFor(input: { selector?: string }) {
  // Do not allow using a field's value attribute or checked state as a search oracle.
  if (input.selector && !/^[.#]?[a-z_][\w-]*(?:[.# ][a-z_][\w-]*)*$/i.test(input.selector))
    throw firefoxError('BROWSER_READ_INVALID_SELECTOR')
  return input.selector ?? ''
}

function identity(input: Pick<BrowserReadParams, 'sessionId' | 'pageId'>, document: FirefoxDocument) {
  return { sessionId: input.sessionId, pageId: input.pageId, url: redactBrowserDiagnosticUrl(document.url), title: document.title, documentRevision: 0 }
}

export function observation(input: BrowserObserveParams, doc: FirefoxDocument, data: unknown, ready: boolean) {
  const source = snapshot.safeParse(data)
  if (!source.success)
    stale()
  const elements: BrowserObservedElement[] = []
  const result: BrowserObservation = {
    ...identity(input, doc),
    observationId: randomUUID(),
    mode: 'semantic',
    status: ready ? 'ready' : 'loading',
    elements,
    truncated: false,
  }
  const reasons: NonNullable<BrowserObservation['truncation']>['reasons'] = []
  if (source.data.truncated)
    reasons.push(source.data.elements.length === input.maxElements ? 'element-limit' : 'text-limit')
  let bytes = getBrowserObservationTextByteLength(result) + 160
  for (const { name, role } of source.data.elements) {
    const element = { ref: `e${elements.length + 1}`, frameId: 'main', name: redactBrowserDiagnosticText(name).slice(0, 1024), role, actions: [], states: [] }
    bytes += getBrowserObservationTextByteLength(element) + 1
    if (bytes > BROWSER_MAX_OBSERVATION_TEXT_BYTES) {
      if (!reasons.includes('text-limit'))
        reasons.push('text-limit')
      break
    }
    elements.push(element)
  }
  if (reasons.length) {
    result.truncated = true
    result.truncation = { reasons }
  }
  return browserObservationSchema.parse(result)
}

export function readContent(input: BrowserReadParams, doc: FirefoxDocument, data: unknown): BrowserReadContent {
  if (input.target || !['text', 'links', 'tables'].includes(input.mode ?? 'text'))
    unsupported()
  const parsed = browserReadSourceSchema.safeParse(data)
  if (!parsed.success || parsed.data.url !== doc.url)
    stale()
  const source = parsed.data
  return {
    ...identity(input, doc),
    frameId: 'main',
    mode: input.mode ?? 'text',
    truncated: source.sourceTruncated,
    sourceTruncated: source.sourceTruncated,
    items: source.items.map((item) => {
      if (item.kind === 'table-row') {
        return {
          ...item,
          caption: redactBrowserDiagnosticText(item.caption).slice(0, 512),
          cells: item.cells.map(cell => redactBrowserDiagnosticText(cell).slice(0, 128)),
        }
      }
      if (item.kind === 'text')
        return { kind: 'text', text: redactBrowserDiagnosticText(item.text) }
      const url = redactBrowserDiagnosticUrl(item.url)
      return { ...item, text: redactBrowserDiagnosticText(item.text).slice(0, 1024), url, ...(url !== item.url && { urlRedacted: true }) }
    }),
  }
}

/** A single bounded cursor per attachment; never reread a later document to serve an old cursor. */
export function createReader() {
  let cached: BrowserReadContent | undefined
  let clearTimer: ReturnType<typeof setTimeout> | undefined
  function clear() {
    clearTimeout(clearTimer)
    cached = undefined
  }
  function read(input: BrowserReadParams, content?: BrowserReadContent) {
    const stored = content ?? cached
    if (!stored || stored.cursor !== input.cursor || stored.sessionId !== input.sessionId || stored.pageId !== input.pageId)
      stale()
    const { items: source, ...info } = stored
    const items: BrowserReadContent['items'] = []
    let bytes = getBrowserObservationTextByteLength(info) + 100
    for (const item of source.slice(0, input.maxItems ?? 40)) {
      bytes += getBrowserObservationTextByteLength(item) + 1
      if (bytes > BROWSER_MAX_OBSERVATION_TEXT_BYTES)
        break
      items.push(item)
    }
    if (source.length && !items.length)
      throw firefoxError('BROWSER_PAGE_FAILED')
    clear()
    const cursor = items.length < source.length ? `${randomUUID()}:${items.length}` : undefined
    const page = browserReadContentSchema.parse({ ...info, items, cursor, truncated: !!cursor || info.sourceTruncated })
    if (cursor) {
      cached = { ...info, items: source.slice(items.length), cursor }
      clearTimer = setTimeout(clear, 120_000)
      clearTimer.unref()
    }
    return page
  }
  return { read, clear }
}
