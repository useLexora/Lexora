import type { KeyboardInputEvent } from 'electron'
import type { z } from 'zod'
import type {
  BrowserAction,
  BrowserErrorCode,
  BrowserFailureReason,
  BrowserObservation,
  BrowserObservationTruncation,
  BrowserReadContent,
  BrowserReadOptions,
  BrowserScreenshotRef,
} from '../../../shared/browser'
import type { BrowserObservationHeader, SemanticBrowserTarget } from './browserObservationProjection'
import type { BrowserPageDiagnostics } from './BrowserPageDiagnostics'
import type { BrowserCursorPoint, BrowserPageFeedback } from './BrowserPageFeedback'
import { randomUUID } from 'node:crypto'
import {
  BROWSER_MAX_OBSERVATION_TEXT_BYTES,
  BROWSER_MAX_SCREENSHOT_BYTES,
  browserObservationSchema,
  getBrowserActionRef,
  getBrowserObservationTextByteLength,
} from '../../../shared/browser'
import { supportsBrowserTargetAction } from '../../../shared/browser/actions'
import { browserTargetActionabilitySchema, cdpAxTreeSchema, cdpBoxModelSchema, cdpDocumentSchema, cdpDomSnapshotSchema, cdpIsolatedWorldSchema, cdpLayoutMetricsSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserContentReader } from './BrowserContentReader'
import { BrowserDebugger } from './BrowserDebugger'
import { collectBrowserRegionNodes, resolveBrowserRegion } from './browserDomRegion'
import { BrowserHostError } from './BrowserHostError'
import { collectDomFieldEntries, collectFrameIds, collectViewportNodeIds, containsVisibleSensitiveFieldMetadata, createScreenshotRef, createTruncation, deduplicateAccessibilityNodes, hasPngSignature, MAX_OBSERVED_FRAMES, normalizeElementLimit, projectElements, scopeAccessibilityNodes } from './browserObservationProjection'
import { BrowserObservationStore } from './BrowserObservationStore'
import { fillBrowserPassword } from './browserPassword'
import {
  projectBrowserObservedValue,
  redactBrowserRuntimeUrl,
} from './browserPrivacy'

interface SemanticBrowserPage {
  insertText: (text: string) => Promise<void>
  sendInputEvent: (event: KeyboardInputEvent) => void
  capturePage: (rect?: { height: number, width: number, x: number, y: number }) => Promise<{
    getSize: () => { height: number, width: number }
    toPNG: () => Uint8Array
  }>
  debugger: {
    attach: (protocolVersion?: string) => void
    detach: () => void
    isAttached: () => boolean
    sendCommand: (
      method: string,
      commandParams?: Record<string, unknown>,
    ) => Promise<unknown>
  }
}

interface SemanticBrowserDriverOptions {
  feedback?: BrowserPageFeedback
  cursorVisible?: () => boolean
  connection?: BrowserDebugger
  createId?: () => string
  createScreenshotId?: () => string
  maxObservations?: number
  now?: () => number
  observationTtlMs?: number
  page: SemanticBrowserPage
}

export interface SemanticBrowserObservationInput {
  mode?: 'semantic' | 'screenshot'
  query?: string
  selector?: string
  maxElements?: number
  pageId: string
  sessionId: string
  status: BrowserObservation['status']
  title: string
  url: string
}

export interface SemanticBrowserActionInput {
  action: BrowserAction
  documentRevision: number
  frameId?: string
  observationId: string
}

export interface SemanticBrowserTargetReference {
  documentRevision: number
  observationId: string
  ref: string
}

export interface SemanticBrowserScreenshotReference {
  documentRevision: number
  observationId: string
  screenshotId: string
}

export interface SemanticBrowserScreenshot {
  bytes: Uint8Array
  mimeType: 'image/png'
}

export type { SemanticBrowserTarget } from './browserObservationProjection'

type SemanticBrowserDriverErrorCode = Extract<
  BrowserErrorCode,
  | 'BROWSER_HUMAN_INPUT_REQUIRED'
  | 'BROWSER_TARGET_REQUIRED'
  | 'BROWSER_PAGE_FAILED'
  | 'BROWSER_TARGET_STALE'
>

const DEFAULT_OBSERVATION_TTL_MS = 120_000
const BROWSER_ACTION_OBJECT_GROUP = 'lexora-browser-action'
const BROWSER_TARGET_ACTIONABILITY_FUNCTION = `async function (checkClickability) {
  const text = this instanceof Text ? this : null
  const element = text ? text.parentElement : this
  const emptyFieldMetadata = { ariaLabel: '', autocomplete: '', id: '', label: '', name: '', placeholder: '', type: '' }
  if (!(element instanceof Element) || !element.isConnected) {
    return { connected: false, covered: false, disabled: true, editable: false, fieldMetadata: emptyFieldMetadata, focusable: false, readOnly: true, selectable: false, stable: false, visible: false }
  }
  const readFieldText = value => typeof value === 'string' ? value.slice(0, 1024) : ''
  const nativeLabels = 'labels' in element && element.labels
    ? Array.from(element.labels).slice(0, 16).map(label => label.textContent || '').join(' ')
    : ''
  const labelledBy = readFieldText(element.getAttribute('aria-labelledby')).split(/\\s+/).filter(Boolean).slice(0, 16)
    .map(id => element.ownerDocument.getElementById(id)?.textContent || '').join(' ')
  const fieldMetadata = {
    ariaLabel: readFieldText(element.getAttribute('aria-label')),
    autocomplete: readFieldText(element.getAttribute('autocomplete')),
    id: readFieldText(element.id),
    label: readFieldText(nativeLabels + ' ' + labelledBy),
    name: readFieldText(element.getAttribute('name')),
    placeholder: readFieldText(element.getAttribute('placeholder')),
    type: readFieldText(element instanceof HTMLInputElement ? element.type : element.getAttribute('type')),
  }
  const view = element.ownerDocument.defaultView
  const style = view?.getComputedStyle(element)
  const bounds = text ? element.ownerDocument.createRange() : element
  if (text) bounds.selectNodeContents(text)
  const before = bounds.getBoundingClientRect()
  let after = before
  if (checkClickability && view) {
    await new Promise(resolve => {
      let frame
      const finish = () => {
        view.clearTimeout(timer)
        if (frame !== undefined)
          view.cancelAnimationFrame(frame)
        resolve()
      }
      const timer = view.setTimeout(finish, 100)
      frame = view.requestAnimationFrame(() => {
        frame = view.requestAnimationFrame(finish)
      })
    })
    after = bounds.getBoundingClientRect()
  }
  const centerX = after.left + after.width / 2
  const centerY = after.top + after.height / 2
  const hit = checkClickability ? element.ownerDocument.elementFromPoint(centerX, centerY) : element
  const covered = checkClickability && (!hit || (hit !== element && (!!text || !element.contains(hit))))
  const stable = !checkClickability || (
    Math.abs(before.left - after.left) <= 0.5
    && Math.abs(before.top - after.top) <= 0.5
    && Math.abs(before.width - after.width) <= 0.5
    && Math.abs(before.height - after.height) <= 0.5
  )
  const disabled = ('disabled' in element && Boolean(element.disabled)) || element.getAttribute('aria-disabled') === 'true'
  const readOnly = ('readOnly' in element && Boolean(element.readOnly)) || element.getAttribute('aria-readonly') === 'true'
  const editable = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable
  const focusable = element.tabIndex >= 0 || editable || element instanceof HTMLButtonElement || element instanceof HTMLSelectElement || (element instanceof HTMLAnchorElement && Boolean(element.href))
  return {
    connected: element.isConnected && (!text || text.parentElement === element),
    covered,
    disabled,
    editable,
    fieldMetadata,
    focusable,
    readOnly,
    selectable: element instanceof HTMLSelectElement,
    stable,
    visible: Boolean(style && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && after.width > 0 && after.height > 0),
  }
}`
const BROWSER_OBSERVATION_READY_EXPRESSION = `new Promise(resolve => {
  let quietTimer
  let observer
  const finish = () => {
    clearTimeout(quietTimer)
    clearTimeout(deadline)
    observer?.disconnect()
    document.removeEventListener('DOMContentLoaded', start)
    resolve(document.readyState !== 'loading')
  }
  const schedule = () => {
    clearTimeout(quietTimer)
    quietTimer = setTimeout(finish, 100)
  }
  const start = () => {
    observer = new MutationObserver(schedule)
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
    schedule()
  }
  const deadline = setTimeout(finish, 750)
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { once: true })
  else
    start()
})`
const BROWSER_SELECT_FUNCTION = `function (values) {
  if (!(this instanceof HTMLSelectElement) || !this.isConnected || this.disabled)
    return false
  const requested = new Set(values)
  const available = new Set(Array.from(this.options, option => option.value))
  if (values.some(value => !available.has(value)) || (!this.multiple && values.length !== 1))
    return false
  for (const option of this.options)
    option.selected = requested.has(option.value)
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}`
const BROWSER_SCROLL_TARGET_FUNCTION = `function (direction, amount) {
  if (!(this instanceof Element) || !this.isConnected)
    return false
  let container = this.parentElement
  while (container) {
    const style = container.ownerDocument.defaultView?.getComputedStyle(container)
    if (style && /(auto|scroll)/.test(style.overflowY) && container.scrollHeight > container.clientHeight)
      break
    container = container.parentElement
  }
  const target = container || this.ownerDocument.scrollingElement
  if (!target)
    return false
  const viewport = container ? container.clientHeight : this.ownerDocument.defaultView?.innerHeight || 0
  target.scrollBy({ behavior: 'instant', top: (direction === 'down' ? 1 : -1) * viewport * (amount === 'page' ? 1 : 0.5) })
  return true
}`

function BROWSER_POINT_PRIVACY_EXPRESSION(x: number, y: number) {
  return `(() => {
  const hit = document.elementFromPoint(${x}, ${y})
  const element = hit instanceof Element ? (hit.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]') || hit) : null
  if (!(element instanceof Element))
    return null
  const tag = element.tagName.toUpperCase()
  const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
  const roleAttr = (element.getAttribute('role') || '').toLowerCase()
  const isValueRole = ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton'].includes(roleAttr)
  if (!isEditable && !isValueRole)
    return null
  const read = v => typeof v === 'string' ? v.slice(0, 1024) : ''
  const nativeLabels = 'labels' in element && element.labels
    ? Array.from(element.labels).slice(0, 16).map(label => label.textContent || '').join(' ')
    : ''
  return {
    ariaLabel: read(element.getAttribute('aria-label')),
    autocomplete: read(element.getAttribute('autocomplete')),
    id: read(element.id),
    label: read(nativeLabels),
    name: read(element.getAttribute('name')),
    placeholder: read(element.getAttribute('placeholder')),
    type: read(element instanceof HTMLInputElement ? element.type : element.getAttribute('type')),
  }
})()`
}

export class SemanticBrowserDriverError extends Error {
  readonly code: SemanticBrowserDriverErrorCode
  readonly reason: BrowserFailureReason | null

  constructor(
    code: SemanticBrowserDriverErrorCode = 'BROWSER_PAGE_FAILED',
    reason: BrowserFailureReason | null = null,
    message?: string,
  ) {
    super(message ?? (code === 'BROWSER_TARGET_STALE'
      ? 'Browser target reference is stale'
      : code === 'BROWSER_HUMAN_INPUT_REQUIRED'
        ? 'Browser input requires human control'
        : 'Browser semantic observation failed'))
    this.code = code
    this.reason = reason
    this.name = 'SemanticBrowserDriverError'
  }
}

export class SemanticBrowserDriver {
  readonly #createId: () => string
  readonly #feedback?: BrowserPageFeedback
  readonly #cursorVisible?: () => boolean
  readonly #createScreenshotId: () => string
  readonly #now: () => number
  readonly #observations: BrowserObservationStore
  readonly #passwordFields = new Set<number>()
  readonly #observationTtlMs: number
  readonly #contentReader: BrowserContentReader
  readonly #page: SemanticBrowserPage
  #documentRevision = 0
  #disposed = false
  readonly #connection: BrowserDebugger
  readonly #ownsConnection: boolean

  constructor(options: SemanticBrowserDriverOptions) {
    this.#createId = options.createId ?? randomUUID
    this.#feedback = options.feedback
    this.#cursorVisible = options.cursorVisible
    this.#createScreenshotId = options.createScreenshotId ?? randomUUID
    this.#now = options.now ?? Date.now
    this.#observationTtlMs = options.observationTtlMs ?? DEFAULT_OBSERVATION_TTL_MS
    this.#contentReader = new BrowserContentReader(this.#now, this.#observationTtlMs)
    this.#observations = new BrowserObservationStore({ now: this.#now, ttlMs: this.#observationTtlMs, maxObservations: options.maxObservations })
    this.#page = options.page
    this.#connection = options.connection ?? new BrowserDebugger(options.page.debugger)
    this.#ownsConnection = !options.connection
  }

  async waitForObservationReady(): Promise<void> {
    this.#assertActive()
    this.#ensureDebugger()
    const revision = this.#documentRevision
    const tree = await this.#connection.sendCommand('Page.getFrameTree')
    const frameId = collectFrameIds(tree).frameIds[0]
    if (!frameId)
      throw new SemanticBrowserDriverError()
    const { executionContextId } = cdpIsolatedWorldSchema.parse(
      await this.#connection.sendCommand('Page.createIsolatedWorld', {
        frameId,
        worldName: 'lexora-browser-readiness',
      }),
    )
    const result = cdpRuntimeResultSchema.parse(await this.#connection.sendCommand('Runtime.evaluate', {
      contextId: executionContextId,
      expression: BROWSER_OBSERVATION_READY_EXPRESSION,
      awaitPromise: true,
      returnByValue: true,
      timeout: 1_500,
    }))
    this.#assertActive()
    if (revision !== this.#documentRevision)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'DOCUMENT_CHANGED')
    if (result.exceptionDetails || result.result.value !== true)
      throw new SemanticBrowserDriverError()
  }

  async observe(input: SemanticBrowserObservationInput): Promise<BrowserObservation> {
    try {
      this.#assertActive()
      this.#ensureDebugger()
      const revision = this.#documentRevision
      const [
        frameTreeResult,
        documentResult,
        domSnapshotResult,
        layoutMetricsResult,
      ] = await Promise.allSettled([
        this.#connection.sendCommand('Page.getFrameTree'),
        this.#connection.sendCommand('DOM.getDocument', {
          depth: 0,
          pierce: true,
        }),
        this.#connection.sendCommand('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
        }),
        this.#connection.sendCommand('Page.getLayoutMetrics'),
      ])
      const document = documentResult.status === 'fulfilled' ? cdpDocumentSchema.safeParse(documentResult.value) : undefined
      const domResult = domSnapshotResult.status === 'fulfilled' ? cdpDomSnapshotSchema.safeParse(domSnapshotResult.value) : undefined
      const domSnapshot = domResult?.success ? domResult.data : undefined
      if (!domSnapshot && input.mode !== 'screenshot')
        throw new SemanticBrowserDriverError()
      const metricsResult = layoutMetricsResult.status === 'fulfilled' ? cdpLayoutMetricsSchema.safeParse(layoutMetricsResult.value) : undefined
      const layoutMetrics = metricsResult?.success ? metricsResult.data : undefined
      const frameTree = frameTreeResult.status === 'fulfilled'
        ? collectFrameIds(frameTreeResult.value)
        : { frameIds: [], truncated: false }
      const mainFrameId = (document?.success ? document.data.root.frameId : undefined) ?? frameTree.frameIds[0]
      const observedFrameIds = mainFrameId
        ? [mainFrameId, ...frameTree.frameIds.filter(frameId => frameId !== mainFrameId)].slice(0, MAX_OBSERVED_FRAMES)
        : []
      const accessibilityResults = await Promise.allSettled(observedFrameIds.map(async (frameId) => {
        const result = await this.#connection.sendCommand(
          'Accessibility.getFullAXTree',
          { frameId },
        )
        return scopeAccessibilityNodes(
          cdpAxTreeSchema.parse(result).nodes,
          frameId,
        )
      }))
      const mainFrameAccessibility = accessibilityResults[0]
      const semanticUnavailable = !mainFrameAccessibility || mainFrameAccessibility.status === 'rejected'
      const unavailableFrameCount = accessibilityResults.filter(
        result => result.status === 'rejected',
      ).length
      const accessibilityNodes = deduplicateAccessibilityNodes(
        accessibilityResults.flatMap(result => (
          result.status === 'fulfilled' ? result.value : []
        )),
      )
      const viewport = layoutMetrics
        ? {
            height: layoutMetrics.cssVisualViewport.clientHeight,
            width: layoutMetrics.cssVisualViewport.clientWidth,
            x: layoutMetrics.cssVisualViewport.pageX,
            y: layoutMetrics.cssVisualViewport.pageY,
          }
        : undefined
      const viewportNodeIds = domSnapshot && viewport && mainFrameId
        ? collectViewportNodeIds(domSnapshot, mainFrameId, viewport)
        : new Set<number>()
      const fieldEntries = domSnapshot ? collectDomFieldEntries(domSnapshot) : new Map()
      const fieldMetadata = new Map([...fieldEntries.entries()].map(([id, entry]) => [id, entry.attributes]))

      const observationHeader: BrowserObservationHeader = {
        documentRevision: revision,
        observationId: this.#createId(),
        pageId: input.pageId,
        sessionId: input.sessionId,
        status: input.status,
        title: input.title.slice(0, 512),
        url: redactBrowserRuntimeUrl(input.url),
      }
      const maxElements = normalizeElementLimit(input.maxElements)
      if (input.selector && (!domSnapshot || !mainFrameId || !document?.success))
        throw new SemanticBrowserDriverError()
      const regionBackendNodeId = input.selector && domSnapshot && mainFrameId && document?.success
        ? await resolveBrowserRegion(this.#connection, document.data.root.nodeId, input.selector)
        : undefined
      const region = regionBackendNodeId !== undefined && domSnapshot && mainFrameId
        ? collectBrowserRegionNodes(domSnapshot, mainFrameId, regionBackendNodeId)
        : undefined
      const projected = projectElements(
        accessibilityNodes,
        mainFrameId ?? '',
        maxElements,
        observationHeader,
        viewportNodeIds,
        fieldMetadata,
        { query: input.query, passwordFields: this.#passwordFields, ...(region ? { region: { frameId: mainFrameId, nodes: region } } : {}) },
      )
      const truncationReasons = new Set<BrowserObservationTruncation['reasons'][number]>()
      if (
        frameTree.truncated
        || frameTree.frameIds.some(frameId => !observedFrameIds.includes(frameId))
      ) {
        truncationReasons.add('frame-limit')
      }
      if (unavailableFrameCount > 0 || semanticUnavailable || !domSnapshot)
        truncationReasons.add('frame-unavailable')
      if (projected.truncationReason)
        truncationReasons.add(projected.truncationReason)
      if (input.mode === 'screenshot')
        truncationReasons.clear()

      const screenshotReasons: BrowserScreenshotRef['reasons'] = input.mode === 'screenshot' ? ['explicit-request'] : []
      let screenshotIssue: BrowserObservation['screenshotIssue']
      let screenshot: { bytes: Uint8Array, clipped?: boolean, height: number, screenshotId: string, width: number } | undefined
      if (screenshotReasons.length > 0) {
        if (!domSnapshot || !domSnapshot.documents.some(document => domSnapshot.strings[document.frameId] === mainFrameId)) {
          screenshotIssue = 'privacy-unavailable'
        }
        else if (projected.containsVisibleSensitiveValues || containsVisibleSensitiveFieldMetadata(fieldEntries, viewportNodeIds, region)
          || [...this.#passwordFields].some(id => viewportNodeIds.has(id) && (!region || region.has(id)))) {
          screenshotIssue = 'sensitive-input'
        }
        else {
          try {
            const clip = regionBackendNodeId !== undefined
              ? await this.#resolveClipRect(regionBackendNodeId, viewport, layoutMetrics?.cssVisualViewport.zoom ?? 1)
              : undefined
            screenshot = await this.#captureScreenshot(clip)
          }
          catch { screenshotIssue = 'capture-failed' }
        }
      }
      this.#assertActive()
      if (revision !== this.#documentRevision)
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'DOCUMENT_CHANGED')
      let observation: BrowserObservation

      while (true) {
        const truncation = createTruncation(
          truncationReasons,
          maxElements,
        )
        const screenshotRef = screenshot
          ? createScreenshotRef(screenshot, screenshotReasons)
          : undefined
        const candidate = {
          ...observationHeader,
          elements: input.mode === 'screenshot' ? [] : projected.elements,
          ...(input.mode === 'screenshot' ? { mode: 'screenshot' as const } : {}),
          ...(semanticUnavailable && input.mode !== 'screenshot' ? { semanticUnavailable: true as const } : {}),
          ...(screenshotIssue ? { screenshotIssue } : {}),
          ...(screenshotRef ? { screenshot: screenshotRef } : {}),
          truncated: Boolean(truncation),
          ...(truncation ? { truncation } : {}),
        }
        if (
          getBrowserObservationTextByteLength(candidate)
          <= BROWSER_MAX_OBSERVATION_TEXT_BYTES
        ) {
          observation = browserObservationSchema.parse(candidate)
          break
        }

        truncationReasons.add('text-limit')
        const removed = projected.elements.pop()
        if (!removed)
          throw new SemanticBrowserDriverError()
        projected.targets.delete(removed.ref)
      }

      this.#assertActive()
      this.#observations.store(observation.observationId, {
        documentRevision: revision,
        mainFrameId,
        containsSensitiveInputs: projected.containsSensitiveInputs,
        targets: input.mode === 'screenshot' ? new Map() : projected.targets,
        screenshot: screenshot && observation.screenshot
          ? { bytes: screenshot.bytes, ref: observation.screenshot }
          : undefined,
      })
      return observation
    }
    catch (error) {
      if (error instanceof SemanticBrowserDriverError || error instanceof BrowserHostError)
        throw error
      throw new SemanticBrowserDriverError()
    }
  }

  async read(input: BrowserReadOptions & Omit<SemanticBrowserObservationInput, 'mode'>, diagnostics: BrowserPageDiagnostics): Promise<BrowserReadContent> {
    this.#assertActive()
    this.#ensureDebugger()
    const revision = this.#documentRevision
    return this.#contentReader.read(input, {
      assertCurrent: () => {
        this.#assertActive()
        if (revision !== this.#documentRevision)
          throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      },
      connection: this.#connection,
      diagnostics,
      documentRevision: revision,
      resolveTarget: target => this.resolveTarget(target),
    })
  }

  async fillPassword(
    input: SemanticBrowserActionInput,
    origin: string,
    request: () => Promise<string | null>,
    assertControl: () => void,
  ): Promise<void> {
    const target = this.validateAction(input)
    if (input.action.kind !== 'fillPassword' || !target || target.frameId !== this.#observations.get(input.observationId)?.mainFrameId)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    this.#ensureDebugger()
    try {
      await fillBrowserPassword(this.#connection, target, origin, async () => {
        const password = await request()
        if (password !== null)
          this.#passwordFields.add(target.backendDOMNodeId)
        return password
      }, () => {
        assertControl()
        this.assertObservation(input)
      })
    }
    catch (error) {
      if (error instanceof BrowserHostError || error instanceof SemanticBrowserDriverError)
        throw error
      throw new SemanticBrowserDriverError()
    }
  }

  async executeAction(input: SemanticBrowserActionInput, assertControl: () => void = () => {}): Promise<void> {
    try {
      assertControl()
      const target = this.validateAction(input)
      this.#ensureDebugger()
      if (!target) {
        if (input.action.kind === 'clickAt') {
          await this.#clickAt(input.action.x, input.action.y, assertControl, input.action.clickCount)
          return
        }
        if (input.action.kind === 'press') {
          await this.#press(input.action.key)
          return
        }
        if (input.action.kind === 'scroll') {
          await this.#scrollPage(input.action.direction, input.action.amount, assertControl)
          return
        }
        throw new SemanticBrowserDriverError()
      }

      await this.#withLiveTarget(target, input.action, async (objectId) => {
        assertControl()
        if (['fill', 'type', 'press', 'select', 'scroll'].includes(input.action.kind)) {
          await this.#showTarget(target, input.action.kind === 'scroll' ? 'scroll' : 'input')
          assertControl()
        }
        switch (input.action.kind) {
          case 'click':
            await this.#click(target, assertControl, 1)
            return
          case 'dblclick':
            await this.#click(target, assertControl, 2)
            return
          case 'hover':
            await this.#hover(target, assertControl)
            return
          case 'fill':
            await this.#focus(target, objectId)
            assertControl()
            await this.#selectText(objectId)
            assertControl()
            await this.#page.insertText(input.action.text)
            return
          case 'type':
            await this.#focus(target, objectId)
            assertControl()
            await this.#page.insertText(input.action.text)
            return
          case 'press':
            await this.#focus(target, objectId)
            assertControl()
            await this.#press(input.action.key)
            return
          case 'select':
            await this.#select(objectId, input.action.values)
            return
          case 'scroll':
            await this.#scrollTarget(
              objectId,
              input.action.direction,
              input.action.amount,
            )
            return
          default:
            throw new SemanticBrowserDriverError()
        }
      })
    }
    catch (error) {
      if (error instanceof SemanticBrowserDriverError || error instanceof BrowserHostError)
        throw error
      throw new SemanticBrowserDriverError()
    }
  }

  validateAction(input: SemanticBrowserActionInput): SemanticBrowserTarget | null {
    this.#assertActive()
    const reference = {
      documentRevision: input.documentRevision,
      observationId: input.observationId,
    }
    const ref = getBrowserActionRef(input.action)
    if (!ref) {
      this.assertObservation(reference)
      if (input.frameId)
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      if (
        input.action.kind === 'press'
        && this.#observations.get(input.observationId)?.containsSensitiveInputs
      ) {
        throw new SemanticBrowserDriverError('BROWSER_TARGET_REQUIRED')
      }
      return null
    }

    const target = this.resolveTarget({ ...reference, ref })
    if (target.frameId !== input.frameId)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    if (
      target.inputMode
      && input.action.kind !== 'scroll'
      && input.action.kind !== 'wait'
      && !(input.action.kind === 'fillPassword' && target.inputMode === 'password')
    ) {
      throw new SemanticBrowserDriverError('BROWSER_HUMAN_INPUT_REQUIRED')
    }
    if (!supportsBrowserTargetAction(target, input.action))
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    return target
  }

  assertObservation(reference: {
    documentRevision: number
    observationId: string
  }): void {
    this.#assertActive()
    const observation = this.#observations.get(reference.observationId)
    if (
      reference.documentRevision !== this.#documentRevision
      || observation?.documentRevision !== reference.documentRevision
    ) {
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    }
  }

  resolveTarget(reference: SemanticBrowserTargetReference): SemanticBrowserTarget {
    this.assertObservation(reference)
    const observation = this.#observations.get(reference.observationId)
    const target = observation?.targets.get(reference.ref)
    if (
      !target
    ) {
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    }
    return { ...target, actions: [...target.actions] }
  }

  resolveScreenshot(
    reference: SemanticBrowserScreenshotReference,
  ): SemanticBrowserScreenshot {
    this.#assertActive()
    const observation = this.#observations.get(reference.observationId)
    const screenshot = observation?.screenshot
    if (
      reference.documentRevision !== this.#documentRevision
      || observation?.documentRevision !== reference.documentRevision
      || screenshot?.ref.screenshotId !== reference.screenshotId
    ) {
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    }
    return {
      bytes: screenshot.bytes.slice(),
      mimeType: 'image/png',
    }
  }

  get hasProtectedPassword(): boolean {
    return this.#passwordFields.size > 0
  }

  didCommitNavigation(): void {
    this.#passwordFields.clear()
  }

  invalidateDocument(): void {
    this.#assertActive()
    if (this.#documentRevision >= Number.MAX_SAFE_INTEGER)
      throw new SemanticBrowserDriverError()
    this.#documentRevision += 1
    this.#contentReader.clear()
    this.#observations.clear()
  }

  invalidateChildFrames(): void {
    this.#assertActive()
    this.#observations.invalidateChildFrames()
  }

  async isTextVisible(text: string): Promise<boolean> {
    const snapshot = await this.#captureDomSnapshot()
    const needle = normalizeWaitText(text)
    if (!needle)
      return false
    for (const document of snapshot.documents) {
      const layoutText = document.layout.text
      if (!layoutText)
        continue
      for (const index of layoutText) {
        const value = snapshot.strings[index]
        if (value && normalizeWaitText(value).includes(needle))
          return true
      }
    }
    return false
  }

  async isTargetVisible(reference: SemanticBrowserTargetReference): Promise<boolean> {
    const target = this.resolveTarget(reference)
    this.#ensureDebugger()
    let objectId: string
    try {
      const resolved = cdpResolveNodeSchema.parse(
        await this.#connection.sendCommand('DOM.resolveNode', {
          backendNodeId: target.backendDOMNodeId,
          objectGroup: BROWSER_ACTION_OBJECT_GROUP,
        }),
      )
      objectId = resolved.object.objectId
    }
    catch {
      return false
    }
    try {
      const { model } = cdpBoxModelSchema.parse(
        await this.#connection.sendCommand('DOM.getBoxModel', {
          backendNodeId: target.backendDOMNodeId,
        }),
      )
      const { height, width } = quadSize(model.border)
      return width > 0 && height > 0
    }
    catch {
      return false
    }
    finally {
      await this.#connection.sendCommand(
        'Runtime.releaseObject',
        { objectId },
      ).catch(() => {})
    }
  }

  async fingerprintDocument(): Promise<string> {
    const snapshot = await this.#captureDomSnapshot()
    let nodeCount = 0
    let layoutCount = 0
    let textLength = 0
    for (const document of snapshot.documents) {
      nodeCount += document.nodes.backendNodeId.length
      layoutCount += document.layout.nodeIndex.length
      for (const index of document.layout.text ?? [])
        textLength += snapshot.strings[index]?.length ?? 0
    }
    return `${nodeCount}:${layoutCount}:${textLength}`
  }

  async #captureDomSnapshot(): Promise<z.infer<typeof cdpDomSnapshotSchema>> {
    this.#assertActive()
    this.#ensureDebugger()
    try {
      return cdpDomSnapshotSchema.parse(
        await this.#connection.sendCommand('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
        }),
      )
    }
    catch {
      throw new SemanticBrowserDriverError()
    }
  }

  dispose(): void {
    if (this.#disposed)
      return
    this.#disposed = true
    this.#contentReader.clear()
    this.#observations.dispose()
    if (this.#ownsConnection)
      this.#connection.dispose()
  }

  #assertActive(): void {
    if (this.#disposed)
      throw new SemanticBrowserDriverError()
  }

  async #withLiveTarget(
    target: SemanticBrowserTarget,
    action: BrowserAction,
    operation: (objectId: string) => Promise<void>,
  ): Promise<void> {
    let objectId: string
    try {
      const resolved = cdpResolveNodeSchema.parse(
        await this.#connection.sendCommand('DOM.resolveNode', {
          backendNodeId: target.backendDOMNodeId,
          objectGroup: BROWSER_ACTION_OBJECT_GROUP,
        }),
      )
      objectId = resolved.object.objectId
    }
    catch (error) {
      if (error instanceof SemanticBrowserDriverError)
        throw error
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    }

    try {
      if (action.kind === 'click' || action.kind === 'dblclick' || action.kind === 'hover') {
        await this.#connection.sendCommand('DOM.scrollIntoViewIfNeeded', {
          backendNodeId: target.backendDOMNodeId,
        })
      }
      let actionability: z.infer<typeof browserTargetActionabilitySchema>
      try {
        actionability = await this.#readActionability(
          objectId,
          action.kind === 'click' || action.kind === 'dblclick',
        )
      }
      catch {
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      }
      const actionabilityFailure = getLiveTargetFailureReason(action, actionability)
      if (actionabilityFailure) {
        throw new SemanticBrowserDriverError(
          'BROWSER_TARGET_STALE',
          actionabilityFailure,
        )
      }
      if (requiresHumanInputAtActionTime(target, action, actionability))
        throw new SemanticBrowserDriverError('BROWSER_HUMAN_INPUT_REQUIRED')
      await operation(objectId)
    }
    finally {
      await this.#connection.sendCommand(
        'Runtime.releaseObject',
        { objectId },
      ).catch(() => {})
    }
  }

  async #readActionability(objectId: string, checkClickability: boolean) {
    const response = cdpRuntimeResultSchema.parse(
      await this.#connection.sendCommand('Runtime.callFunctionOn', {
        arguments: [{ value: checkClickability }],
        awaitPromise: true,
        functionDeclaration: BROWSER_TARGET_ACTIONABILITY_FUNCTION,
        objectId,
        returnByValue: true,
        silent: true,
      }),
    )
    if (response.exceptionDetails)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    return browserTargetActionabilitySchema.parse(response.result.value)
  }

  #showCursor(point: BrowserCursorPoint) {
    if (this.#cursorVisible?.())
      this.#feedback?.showCursor(point)
  }

  async #showTarget(target: SemanticBrowserTarget, kind: 'input' | 'scroll') {
    if (!this.#cursorVisible?.())
      return
    try {
      const { model } = cdpBoxModelSchema.parse(
        await this.#connection.sendCommand('DOM.getBoxModel', { backendNodeId: target.backendDOMNodeId }),
      )
      this.#showCursor({ ...quadCenter(model.content), kind })
    }
    catch {}
  }

  async #click(target: SemanticBrowserTarget, assertControl: () => void, clickCount = 1): Promise<void> {
    const { model } = cdpBoxModelSchema.parse(
      await this.#connection.sendCommand('DOM.getBoxModel', {
        backendNodeId: target.backendDOMNodeId,
      }),
    )
    const { x, y } = quadCenter(model.content)
    await this.#dispatchClick(x, y, assertControl, clickCount)
  }

  async #dispatchClick(x: number, y: number, assertControl: () => void, clickCount: number): Promise<void> {
    assertControl()
    this.#showCursor({ x, y, kind: 'click' })
    await this.#connection.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    })
    for (let count = 1; count <= clickCount; count += 1) {
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        if (type === 'mousePressed')
          assertControl()
        await this.#connection.sendCommand('Input.dispatchMouseEvent', {
          button: 'left',
          clickCount: count,
          type,
          x,
          y,
        })
      }
    }
  }

  async #hover(target: SemanticBrowserTarget, assertControl: () => void): Promise<void> {
    const { model } = cdpBoxModelSchema.parse(
      await this.#connection.sendCommand('DOM.getBoxModel', {
        backendNodeId: target.backendDOMNodeId,
      }),
    )
    const { x, y } = quadCenter(model.content)
    assertControl()
    this.#showCursor({ x, y, kind: 'hover' })
    await this.#connection.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    })
  }

  async #clickAt(x: number, y: number, assertControl: () => void, clickCount = 1): Promise<void> {
    const { cssVisualViewport } = cdpLayoutMetricsSchema.parse(
      await this.#connection.sendCommand('Page.getLayoutMetrics'),
    )
    if (x < 0 || y < 0 || x > cssVisualViewport.clientWidth || y > cssVisualViewport.clientHeight)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'INVALID_TARGET', 'Click coordinates fall outside the current viewport')
    const tree = await this.#connection.sendCommand('Page.getFrameTree')
    const frameId = collectFrameIds(tree).frameIds[0]
    if (frameId) {
      const { executionContextId } = cdpIsolatedWorldSchema.parse(
        await this.#connection.sendCommand('Page.createIsolatedWorld', {
          frameId,
          worldName: 'lexora-browser-point-check',
        }),
      )
      const hitResult = cdpRuntimeResultSchema.parse(await this.#connection.sendCommand('Runtime.evaluate', {
        contextId: executionContextId,
        expression: BROWSER_POINT_PRIVACY_EXPRESSION(x, y),
        returnByValue: true,
        silent: true,
      }))
      const metadata = hitResult.result.value
      if (metadata && typeof metadata === 'object') {
        const record = metadata as Record<string, unknown>
        const attributes = new Map(
          Object.entries({
            'aria-label': record.ariaLabel,
            'autocomplete': record.autocomplete,
            'id': record.id,
            'label': record.label,
            'name': record.name,
            'placeholder': record.placeholder,
            'type': record.type,
          }).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0),
        )
        if (
          projectBrowserObservedValue({
            attributes,
            description: '',
            hasValue: false,
            name: '',
            protectedField: false,
            role: 'textbox',
            value: undefined,
          }).inputMode === 'human'
        ) {
          throw new SemanticBrowserDriverError('BROWSER_HUMAN_INPUT_REQUIRED')
        }
      }
    }
    await this.#dispatchClick(x, y, assertControl, clickCount)
  }

  async #focus(target: SemanticBrowserTarget, objectId: string): Promise<void> {
    await this.#connection.sendCommand('DOM.focus', {
      backendNodeId: target.backendDOMNodeId,
    })
    const focused = cdpRuntimeResultSchema.parse(await this.#connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function() { return this.isConnected && this.getRootNode().activeElement === this }',
      returnByValue: true,
      silent: true,
    }))
    if (focused.exceptionDetails || focused.result.value !== true)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'TARGET_NOT_FOCUSABLE')
  }

  async #press(key: Extract<BrowserAction, { kind: 'press' }>['key']): Promise<void> {
    const keyCode = key.startsWith('Arrow') ? key.slice(5) : key
    this.#page.sendInputEvent({ type: 'keyDown', keyCode })
    if (key === 'Space' || key === 'Enter')
      this.#page.sendInputEvent({ type: 'char', keyCode: key === 'Space' ? ' ' : '\r' })
    this.#page.sendInputEvent({ type: 'keyUp', keyCode })
  }

  async #selectText(objectId: string): Promise<void> {
    const response = cdpRuntimeResultSchema.parse(await this.#connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function() {
        if (this.matches('input, textarea')) {
          this.select()
        } else {
          const range = this.ownerDocument.createRange()
          range.selectNodeContents(this)
          const selection = this.ownerDocument.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        }
        return this.isConnected && this.getRootNode().activeElement === this
      }`,
      returnByValue: true,
      silent: true,
    }))
    if (response.exceptionDetails || response.result.value !== true)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'TARGET_NOT_FOCUSABLE')
  }

  async #select(objectId: string, values: string[]): Promise<void> {
    const response = cdpRuntimeResultSchema.parse(
      await this.#connection.sendCommand('Runtime.callFunctionOn', {
        arguments: [{ value: values }],
        functionDeclaration: BROWSER_SELECT_FUNCTION,
        objectId,
        returnByValue: true,
        silent: true,
      }),
    )
    if (response.exceptionDetails || response.result.value !== true)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
  }

  async #scrollTarget(
    objectId: string,
    direction: Extract<BrowserAction, { kind: 'scroll' }>['direction'],
    amount: Extract<BrowserAction, { kind: 'scroll' }>['amount'],
  ): Promise<void> {
    const response = cdpRuntimeResultSchema.parse(
      await this.#connection.sendCommand('Runtime.callFunctionOn', {
        arguments: [{ value: direction }, { value: amount }],
        functionDeclaration: BROWSER_SCROLL_TARGET_FUNCTION,
        objectId,
        returnByValue: true,
        silent: true,
      }),
    )
    if (response.exceptionDetails || response.result.value !== true)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
  }

  async #scrollPage(
    direction: Extract<BrowserAction, { kind: 'scroll' }>['direction'],
    amount: Extract<BrowserAction, { kind: 'scroll' }>['amount'],
    assertControl: () => void,
  ): Promise<void> {
    const { cssVisualViewport } = cdpLayoutMetricsSchema.parse(
      await this.#connection.sendCommand('Page.getLayoutMetrics'),
    )
    assertControl()
    this.#showCursor({ kind: 'scroll', x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2 })
    await this.#connection.sendCommand('Input.dispatchMouseEvent', {
      deltaX: 0,
      deltaY: (direction === 'down' ? 1 : -1)
        * cssVisualViewport.clientHeight
        * (amount === 'page' ? 1 : 0.5),
      type: 'mouseWheel',
      x: cssVisualViewport.clientWidth / 2,
      y: cssVisualViewport.clientHeight / 2,
    })
  }

  #ensureDebugger(): void {
    this.#connection.ensureAttached()
  }

  async #resolveClipRect(
    backendNodeId: number,
    viewport: { height: number, width: number, x: number, y: number } | undefined,
    zoom: number,
  ): Promise<{ height: number, width: number, x: number, y: number }> {
    await this.#connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {})
    const { model } = cdpBoxModelSchema.parse(
      await this.#connection.sendCommand('DOM.getBoxModel', { backendNodeId }),
    )
    const xs = [model.border[0], model.border[2], model.border[4], model.border[6]]
    const ys = [model.border[1], model.border[3], model.border[5], model.border[7]]
    // DOM boxes use CSS pixels. capturePage takes window-relative DIP.
    const rawX = Math.max(0, Math.floor(Math.min(...xs) * zoom))
    const rawY = Math.max(0, Math.floor(Math.min(...ys) * zoom))
    const width = Math.ceil(Math.min(Math.max(...xs), viewport?.width ?? Infinity) * zoom) - rawX
    const height = Math.ceil(Math.min(Math.max(...ys), viewport?.height ?? Infinity) * zoom) - rawY
    if (width < 1 || height < 1)
      throw new SemanticBrowserDriverError('BROWSER_PAGE_FAILED', null, 'Screenshot target region is outside the viewport')
    return { height, width, x: rawX, y: rawY }
  }

  async #captureScreenshot(
    clip?: { height: number, width: number, x: number, y: number },
  ): Promise<{
    bytes: Uint8Array
    clipped?: boolean
    height: number
    screenshotId: string
    width: number
  }> {
    const read = () => clip ? this.#page.capturePage(clip) : this.#page.capturePage()
    const image = await (this.#feedback ? this.#feedback.capture(read) : read())
    const { height, width } = image.getSize()
    const bytes = Uint8Array.from(image.toPNG())
    if (
      !Number.isInteger(height)
      || !Number.isInteger(width)
      || height < 1
      || height > 32_768
      || width < 1
      || width > 32_768
      || bytes.byteLength < 8
      || bytes.byteLength > BROWSER_MAX_SCREENSHOT_BYTES
      || !hasPngSignature(bytes)
    ) {
      throw new SemanticBrowserDriverError()
    }
    return {
      bytes,
      ...(clip ? { clipped: true } : {}),
      height,
      screenshotId: this.#createScreenshotId(),
      width,
    }
  }
}

function requiresHumanInputAtActionTime(
  target: SemanticBrowserTarget,
  action: BrowserAction,
  actionability: z.infer<typeof browserTargetActionabilitySchema>,
): boolean {
  if (action.kind === 'scroll')
    return false
  const { fieldMetadata } = actionability
  const attributes = new Map([
    ['aria-label', fieldMetadata.ariaLabel],
    ['autocomplete', fieldMetadata.autocomplete],
    ['id', fieldMetadata.id],
    ['label', fieldMetadata.label],
    ['name', fieldMetadata.name],
    ['placeholder', fieldMetadata.placeholder],
    ['type', fieldMetadata.type],
  ].filter((entry): entry is [string, string] => Boolean(entry[1])))
  return projectBrowserObservedValue({
    attributes,
    description: target.description ?? '',
    hasValue: false,
    name: target.name,
    protectedField: false,
    role: target.role,
    value: undefined,
  }).inputMode === 'human'
}

function getLiveTargetFailureReason(
  action: BrowserAction,
  target: z.infer<typeof browserTargetActionabilitySchema>,
): BrowserFailureReason | null {
  if (!target.connected)
    return 'TARGET_DETACHED'
  if (action.kind !== 'scroll' && !target.visible)
    return 'TARGET_NOT_VISIBLE'
  if (action.kind !== 'scroll' && target.disabled)
    return 'TARGET_DISABLED'
  switch (action.kind) {
    case 'click':
    case 'dblclick':
      if (!target.stable)
        return 'TARGET_UNSTABLE'
      return target.covered ? 'TARGET_COVERED' : null
    case 'hover':
      return null
    case 'fill':
    case 'type':
      if (target.readOnly)
        return 'TARGET_READ_ONLY'
      return target.editable ? null : 'TARGET_NOT_EDITABLE'
    case 'press':
      return target.focusable ? null : 'TARGET_NOT_FOCUSABLE'
    case 'select':
      return target.selectable ? null : 'TARGET_NOT_SELECTABLE'
    case 'scroll':
      return null
    default:
      return 'INVALID_TARGET'
  }
}

function quadCenter(quad: number[]): { x: number, y: number } {
  return {
    x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
    y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
  }
}

function quadSize(quad: number[]): { height: number, width: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]]
  const ys = [quad[1], quad[3], quad[5], quad[7]]
  return {
    height: Math.max(...ys) - Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
  }
}

function normalizeWaitText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase()
}
