import type { BrowserErrorCode } from '../../../shared/browser'
import type { BrowserReadContent, BrowserReadItem, BrowserReadOptions } from '../../../shared/browser/reading'
import type { BrowserDebugger } from './BrowserDebugger'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import type { BrowserPageDiagnostics } from './BrowserPageDiagnostics'
import type { SemanticBrowserObservationInput } from './SemanticBrowserDriver'
import { randomUUID } from 'node:crypto'
import { BROWSER_MAX_OBSERVATION_TEXT_BYTES } from '../../../shared/browser'
import { browserInspectionSourceSchema, browserReadContentSchema, browserReadSourceSchema, isBrowserDiagnosticMode, isBrowserInspectionMode } from '../../../shared/browser/reading'
import { cdpDocumentSchema, cdpIsolatedWorldSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { BROWSER_INSPECTION_FUNCTION } from './browserInspectionScript'
import { collectFrameIds } from './browserObservationProjection'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl, redactBrowserRuntimeUrl } from './browserPrivacy'
import { BROWSER_READ_FUNCTION } from './browserReadScript'

type ReadInput = BrowserReadOptions & Omit<SemanticBrowserObservationInput, 'mode'>
interface ReadContext {
  assertCurrent: () => void
  connection: BrowserDebugger
  diagnostics: BrowserPageDiagnostics
  documentRevision: number
  resolveTarget: (target: NonNullable<BrowserReadOptions['target']>) => SemanticBrowserTarget
}

interface StoredRead {
  content: Omit<BrowserReadContent, 'cursor' | 'items' | 'truncated'>
  expiresAt: number
  items: BrowserReadItem[]
}

export class BrowserContentReader {
  readonly #reads = new Map<string, StoredRead>()
  readonly #now: () => number
  readonly #ttlMs: number
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(now: () => number, ttlMs: number) {
    this.#now = now
    this.#ttlMs = ttlMs
  }

  async read(input: ReadInput, context: ReadContext): Promise<BrowserReadContent> {
    this.#prune()
    let readId: string
    let offset = 0
    if (input.cursor) {
      const [id, position] = input.cursor.split(':')
      readId = id
      offset = Number(position)
    }
    else {
      readId = randomUUID()
      const { mode } = input
      const diagnostic = isBrowserDiagnosticMode(mode)
      const { items, ...source } = diagnostic && !isBrowserInspectionMode(mode)
        ? { ...await context.diagnostics.capture(mode, input.filter, context.connection), url: redactBrowserDiagnosticUrl(input.url) }
        : await readDocument(input, context, readId)
      context.assertCurrent()
      this.#reads.set(readId, {
        content: {
          ...source,
          documentRevision: context.documentRevision,
          mode: mode ?? 'text',
          pageId: input.pageId,
          sessionId: input.sessionId,
          title: mode === 'form' ? '' : (diagnostic ? redactBrowserDiagnosticText(input.title) : input.title).slice(0, 512),
        },
        expiresAt: this.#now() + this.#ttlMs,
        items,
      })
      while (this.#reads.size > 4)
        this.#reads.delete(this.#reads.keys().next().value!)
      this.#scheduleExpiry()
    }
    context.assertCurrent()
    const stored = this.#reads.get(readId)
    if (!stored || stored.content.pageId !== input.pageId || stored.content.sessionId !== input.sessionId || stored.content.documentRevision !== context.documentRevision || offset > stored.items.length)
      throw readFailure('BROWSER_TARGET_STALE')
    const items: BrowserReadItem[] = []
    let next = offset
    while (next < stored.items.length && items.length < (input.maxItems ?? 40)) {
      const candidate = { ...stored.content, items: [...items, stored.items[next]], cursor: `${readId}:${next + 1}`, truncated: true }
      if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > BROWSER_MAX_OBSERVATION_TEXT_BYTES)
        break
      items.push(stored.items[next++])
    }
    if (!items.length && next < stored.items.length)
      throw readFailure('BROWSER_PAGE_FAILED')
    return browserReadContentSchema.parse({
      ...stored.content,
      ...(next < stored.items.length ? { cursor: `${readId}:${next}` } : {}),
      items,
      truncated: next < stored.items.length || stored.content.sourceTruncated,
    })
  }

  clear(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#reads.clear()
  }

  #prune(): void {
    for (const [id, read] of this.#reads) {
      if (read.expiresAt <= this.#now())
        this.#reads.delete(id)
    }
  }

  #scheduleExpiry(): void {
    clearTimeout(this.#timer)
    if (!this.#reads.size)
      return
    const expiresAt = Math.min(...[...this.#reads.values()].map(read => read.expiresAt))
    this.#timer = setTimeout(() => {
      this.#prune()
      this.#scheduleExpiry()
    }, Math.max(1, expiresAt - this.#now()))
    this.#timer.unref()
  }
}

async function readDocument(input: ReadInput, context: ReadContext, readId: string) {
  const target = input.target ? context.resolveTarget(input.target) : null
  if (target && target.frameId !== input.target?.frameId)
    throw readFailure('BROWSER_TARGET_STALE')
  const connection = context.connection.session(target?.sessionId)
  const inspection = isBrowserInspectionMode(input.mode)
  const recordingSince = inspection ? context.diagnostics.recordingSince : undefined
  const objectGroup = `lexora-browser-read-${readId}`
  try {
    let frameId = target?.frameId
    let backendNodeId = target?.backendDOMNodeId
    if (!target) {
      const document = cdpDocumentSchema.parse(await connection.sendCommand('DOM.getDocument', { depth: 0, pierce: true }))
      backendNodeId = document.root.backendNodeId
      frameId = document.root.frameId ?? collectFrameIds(await connection.sendCommand('Page.getFrameTree')).frameIds[0]
    }
    if (!frameId || !backendNodeId)
      throw readFailure('BROWSER_PAGE_FAILED')
    context.assertCurrent()
    const world = cdpIsolatedWorldSchema.parse(await connection.sendCommand('Page.createIsolatedWorld', { frameId, worldName: 'lexora-browser-read' }))
    const resolved = cdpResolveNodeSchema.parse(await connection.sendCommand('DOM.resolveNode', {
      backendNodeId,
      executionContextId: world.executionContextId,
      objectGroup,
    }))
    context.assertCurrent()
    const result = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      arguments: [{ value: input.mode ?? 'text' }, { value: input.selector ?? null }, ...inspection ? [{ value: recordingSince }] : []],
      functionDeclaration: inspection ? BROWSER_INSPECTION_FUNCTION : BROWSER_READ_FUNCTION,
      objectId: resolved.object.objectId,
      returnByValue: true,
    }))
    if (result.exceptionDetails)
      throw readFailure('BROWSER_PAGE_FAILED')
    const value = result.result.value
    if (value && typeof value === 'object' && 'error' in value)
      throw readFailure(value.error === 'invalid-selector' ? 'BROWSER_READ_INVALID_SELECTOR' : 'BROWSER_TARGET_STALE')
    if (inspection) {
      const source = browserInspectionSourceSchema.parse(value)
      const needle = input.filter?.trim().toLowerCase()
      const items = source.items.map((item) => {
        if (item.kind !== input.mode)
          throw readFailure('BROWSER_PAGE_FAILED')
        return item.kind === 'resources' ? { ...item, url: redactBrowserDiagnosticUrl(item.url) } : item
      }).filter(item => !needle || (item.kind === 'resources' && [item.url, item.initiatorType].some(field => field.toLowerCase().includes(needle))))
      return {
        frameId,
        items,
        ...input.mode === 'resources' ? { recordingSince } : {},
        sourceTruncated: source.sourceTruncated,
        url: input.mode === 'form' && /^https?:/i.test(input.url) ? new URL(input.url).origin : redactBrowserDiagnosticUrl(input.url),
      }
    }
    const source = browserReadSourceSchema.parse(value)
    const items = source.items.map((item) => {
      if (item.kind !== 'link')
        return item
      const url = redactBrowserRuntimeUrl(item.url)
      return { ...item, url, ...(url !== item.url ? { urlRedacted: true } : {}) }
    })
    const url = source.url === 'about:srcdoc' ? 'about:blank' : redactBrowserRuntimeUrl(source.url)
    return { frameId, items, sourceTruncated: source.sourceTruncated, url }
  }
  finally {
    await connection.sendCommand('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

function readFailure(code: BrowserErrorCode): BrowserHostError {
  return new BrowserHostError(code, code)
}
