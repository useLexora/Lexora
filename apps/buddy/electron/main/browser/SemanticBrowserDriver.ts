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
import type { BrowserUploadFile } from '../../../shared/browser/browserFileTransfer'
import type { BrowserPasswordAnswer } from '../../../shared/browser/browserPasswords'
import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserInputPage } from './browserActionInput'
import type { BrowserActionContext } from './browserActionTarget'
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
import { executeKeyboardAction, executeScrollAction, executeSelectAction, validateBrowserPress } from './browserActionInput'
import { executePointerAction } from './browserActionPointer'
import { withBrowserTarget } from './browserActionTarget'
import { cdpAxTreeSchema, cdpBoxModelSchema, cdpDocumentSchema, cdpDomSnapshotSchema, cdpIsolatedWorldSchema, cdpLayoutMetricsSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserContentReader } from './BrowserContentReader'
import { BrowserDebugger } from './BrowserDebugger'
import { collectBrowserRegionNodes, resolveBrowserRegion } from './browserDomRegion'
import { uploadBrowserFiles } from './browserFileTransfer'
import { captureBrowserFullPage } from './browserFullPageScreenshot'
import { BrowserHostError } from './BrowserHostError'
import { collectDomFieldEntries, collectFrameIds, collectViewportNodeIds, containsVisibleSensitiveFieldMetadata, createScreenshotRef, createTruncation, deduplicateAccessibilityNodes, hasPngSignature, MAX_OBSERVED_FRAMES, normalizeElementLimit, projectElements, scopeAccessibilityNodes } from './browserObservationProjection'
import { BrowserObservationStore } from './BrowserObservationStore'
import { fillBrowserPassword } from './browserPassword'
import { redactBrowserRuntimeUrl } from './browserPrivacy'

interface SemanticBrowserPage extends BrowserInputPage {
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
  actionTargetRef?: string
  compact?: boolean
  includeDiff?: boolean
  fullPage?: boolean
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

interface ValidatedTargets {
  target: SemanticBrowserTarget | null
  username?: SemanticBrowserTarget
  submit?: SemanticBrowserTarget
  destination?: SemanticBrowserTarget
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
  #sensitiveInputs = true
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
      const documentTask = this.#connection.sendCommand('DOM.getDocument', { depth: 0, pierce: true })
        .then(value => cdpDocumentSchema.safeParse(value).data, () => undefined)
      const regionBackendNodeId = input.selector
        ? await resolveBrowserRegion(this.#connection, (await documentTask)?.root.nodeId, input.selector)
        : undefined
      // Both the privacy snapshot and captured pixels must reflect the scrolled viewport.
      if (input.mode === 'screenshot' && !input.fullPage && regionBackendNodeId !== undefined)
        await this.#connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: regionBackendNodeId }).catch(() => {})
      const frameAvailable = input.mode !== 'screenshot' || !this.#feedback
        || await this.#feedback.waitForPaint().then(() => true, () => false)
      const [
        frameTreeResult,
        domSnapshotResult,
        layoutMetricsResult,
      ] = await Promise.allSettled([
        this.#connection.sendCommand('Page.getFrameTree'),
        this.#connection.sendCommand('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
        }),
        this.#connection.sendCommand('Page.getLayoutMetrics'),
      ])
      const document = await documentTask
      const domResult = domSnapshotResult.status === 'fulfilled' ? cdpDomSnapshotSchema.safeParse(domSnapshotResult.value) : undefined
      const domSnapshot = domResult?.success ? domResult.data : undefined
      if (!domSnapshot && input.mode !== 'screenshot')
        throw new SemanticBrowserDriverError()
      const metricsResult = layoutMetricsResult.status === 'fulfilled' ? cdpLayoutMetricsSchema.safeParse(layoutMetricsResult.value) : undefined
      const layoutMetrics = metricsResult?.success ? metricsResult.data : undefined
      const frameTree = frameTreeResult.status === 'fulfilled'
        ? collectFrameIds(frameTreeResult.value)
        : { frameIds: [], truncated: false }
      const mainFrameId = document?.root.frameId ?? frameTree.frameIds[0]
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
      if (input.selector && (!domSnapshot || !mainFrameId))
        throw new SemanticBrowserDriverError()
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
        {
          actionTargetRef: input.actionTargetRef,
          screenshotOnly: input.mode === 'screenshot',
          compact: input.compact,
          includeDiff: input.includeDiff,
          previous: this.#observations.latestSemantic(),
          nextRef: () => this.#observations.nextRef(),
          frameTree: frameTreeResult.status === 'fulfilled' ? frameTreeResult.value : undefined,
          domSnapshot,
          fieldEntries,
          viewport,
          query: input.query,
          passwordFields: this.#passwordFields,
          ...(region ? { region: { frameId: mainFrameId, nodes: region } } : {}),
        },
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
      let screenshot: { bytes: Uint8Array, clipped?: boolean, fullPage?: boolean, height: number, screenshotId: string, width: number } | undefined
      if (screenshotReasons.length > 0) {
        if (!frameAvailable) {
          screenshotIssue = 'capture-failed'
        }
        else if (input.fullPage) {
          const full = await captureBrowserFullPage({
            connection: this.#connection,
            feedback: this.#feedback,
            screenshotId: this.#createScreenshotId(),
            mainFrameId,
            frameTree: frameTreeResult.status === 'fulfilled' ? frameTreeResult.value : undefined,
            domSnapshot,
            layoutMetrics,
            privacyUnavailable: semanticUnavailable || unavailableFrameCount > 0 || !!input.selector,
            sensitive: projected.containsSensitiveInputs || this.#passwordFields.size > 0,
          })
          screenshot = full.screenshot
          screenshotIssue = full.screenshotIssue
        }
        else if (!domSnapshot || !domSnapshot.documents.some(document => domSnapshot.strings[document.frameId] === mainFrameId)) {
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
          ...(input.mode !== 'screenshot' && projected.diff ? { diff: projected.diff } : {}),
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
        if (projected.diff) {
          projected.diff.added = projected.diff.added.filter(ref => ref !== removed.ref)
          projected.diff.changed = projected.diff.changed.filter(ref => ref !== removed.ref)
          projected.diff.partial = true
        }
      }

      this.#assertActive()
      this.#sensitiveInputs = semanticUnavailable || unavailableFrameCount > 0 || !domSnapshot || projected.containsSensitiveInputs
      this.#observations.store(observation.observationId, {
        documentRevision: revision,
        mainFrameId,
        containsSensitiveInputs: projected.containsSensitiveInputs,
        targets: input.mode === 'screenshot' ? new Map() : projected.targets,
        semantic: input.mode === 'screenshot' ? undefined : projected.semantic,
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
    request: (mode: 'login' | 'password' | 'otp') => Promise<BrowserPasswordAnswer | null>,
    assertControl: () => void,
    onDispatch?: () => void,
    onSubmit?: () => void,
  ): Promise<BrowserActionReceipt> {
    assertControl()
    const { target, username, submit } = this.#validateAction(input)
    if ((input.action.kind !== 'fillPassword' && input.action.kind !== 'authenticate') || !target)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    const mode = target.inputMode === 'otp' ? 'otp' : username ? 'login' : 'password'
    const revision = input.documentRevision
    const assertCurrent = () => {
      assertControl()
      this.assertDocumentRevision(revision)
    }
    this.#ensureDebugger()
    try {
      return await fillBrowserPassword(this.#connection, target, origin, () => request(mode), assertCurrent, {
        mode,
        username,
        submit,
        onProgress: (phase) => {
          if (phase === 'submitting') {
            assertCurrent()
            onSubmit?.()
            return
          }
          if (phase !== 'filling')
            return
          assertCurrent()
          this.#passwordFields.add(target.backendDOMNodeId)
          if (username)
            this.#passwordFields.add(username.backendDOMNodeId)
          onDispatch?.()
          assertCurrent()
        },
      })
    }
    catch (error) {
      if (error instanceof BrowserHostError || error instanceof SemanticBrowserDriverError)
        throw error
      throw new SemanticBrowserDriverError()
    }
  }

  async upload(
    input: SemanticBrowserActionInput,
    files: BrowserUploadFile[],
    origin: string,
    assertControl: () => void,
    onDispatch: () => void,
  ): Promise<BrowserActionReceipt> {
    assertControl()
    const target = this.validateAction(input)
    if (!target || input.action.kind !== 'upload')
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    this.#ensureDebugger()
    const assertCurrent = () => {
      assertControl()
      this.assertObservation(input)
    }
    await uploadBrowserFiles(this.#connection, target, files, origin, assertCurrent, () => {
      onDispatch()
      assertCurrent()
    })
    return { effect: 'confirmed', evidence: ['files-selected'] }
  }

  async executeAction(
    input: SemanticBrowserActionInput,
    assertControl: () => void = () => {},
    onDispatch?: () => void,
  ): Promise<BrowserActionReceipt> {
    try {
      assertControl()
      const { action, documentRevision, observationId } = input
      const { target, destination } = this.#validateAction(input)
      const observation = this.#observations.get(observationId)
      if (!observation)
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      const { mainFrameId } = observation
      const assertCurrent = () => {
        assertControl()
        this.assertDocumentRevision(documentRevision)
        if (target && target.frameId !== mainFrameId && this.#observations.get(observationId) !== observation)
          throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'DOCUMENT_CHANGED')
      }
      let dispatched = false
      const context: BrowserActionContext = {
        connection: this.#connection,
        mainFrameId,
        assertCurrent,
        dispatch: () => {
          assertCurrent()
          if (!dispatched) {
            dispatched = true
            onDispatch?.()
            assertCurrent()
          }
        },
        isProtected: id => this.#passwordFields.has(id) || [...observation.targets.values()].some(node =>
          node.backendDOMNodeId === id && (node.inputMode || node.actions.includes('upload'))),
        showCursor: point => this.#showCursor(point),
      }
      this.#ensureDebugger()
      if (action.kind === 'scroll') {
        await this.#feedback?.waitForPaint()
        assertCurrent()
        if (!target)
          return await executeScrollAction(context, action)
      }
      const frameId = target?.frameId ?? mainFrameId
      if (!frameId)
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      return await withBrowserTarget(context, target ?? undefined, frameId, action, async (live) => {
        if (['fill', 'type', 'press', 'select', 'scroll'].includes(action.kind))
          await this.#showTarget(live, action.kind === 'scroll' ? 'scroll' : 'input')
        switch (action.kind) {
          case 'click':
          case 'clickAt':
          case 'dblclick':
          case 'download':
          case 'hover':
          case 'setChecked':
            return executePointerAction(context, action, live)
          case 'drag':
            if (!destination)
              throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
            return withBrowserTarget(context, destination, frameId, action, end => executePointerAction(context, action, live, end))
          case 'fill':
          case 'type':
          case 'press':
            return executeKeyboardAction(context, this.#page, live, action)
          case 'select':
            return executeSelectAction(context, live, action)
          case 'scroll':
            return executeScrollAction(context, action, live)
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
    return this.#validateAction(input).target
  }

  #validateAction(input: SemanticBrowserActionInput): ValidatedTargets {
    this.assertObservation(input)
    const { action, documentRevision, observationId } = input
    if (action.kind === 'batch' || action.kind === 'dialog')
      return { target: null }
    if (action.kind === 'press')
      validateBrowserPress(action)
    const ref = getBrowserActionRef(action)
    const observation = this.#observations.get(observationId)
    if (!ref) {
      if (input.frameId)
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
      if (action.kind === 'press' && (observation?.containsSensitiveInputs || this.hasProtectedPassword))
        throw new SemanticBrowserDriverError('BROWSER_TARGET_REQUIRED')
      return { target: null }
    }
    const used = new Set<number>()
    const resolve = (ref: string) => {
      const node = this.resolveTarget({ documentRevision, observationId, ref })
      if (node.frameId !== input.frameId || used.has(node.backendDOMNodeId))
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'INVALID_TARGET')
      used.add(node.backendDOMNodeId)
      return node
    }
    const target = resolve(ref)
    if (target.inputMode && action.kind !== 'scroll' && action.kind !== 'wait'
      && !(action.kind === 'fillPassword' && target.inputMode === 'password')
      && !(action.kind === 'authenticate' && (target.inputMode === 'password' || target.inputMode === 'otp'))) {
      throw new SemanticBrowserDriverError('BROWSER_HUMAN_INPUT_REQUIRED')
    }
    if (!supportsBrowserTargetAction(target, action))
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE')
    if ((action.kind === 'upload' || action.kind === 'download') && target.frameId !== observation?.mainFrameId)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'INVALID_TARGET')
    if (action.kind === 'drag') {
      const destination = resolve(action.toRef)
      if (destination.inputMode)
        throw new SemanticBrowserDriverError('BROWSER_HUMAN_INPUT_REQUIRED')
      if (!supportsBrowserTargetAction(destination, action))
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'INVALID_TARGET')
      return { target, destination }
    }
    if (action.kind === 'authenticate') {
      const username = action.usernameRef ? resolve(action.usernameRef) : undefined
      const submit = action.submitRef ? resolve(action.submitRef) : undefined
      if ((username && (target.inputMode === 'otp' || username.inputMode || username.role !== 'textbox' || !username.actions.includes('fill')))
        || (submit && (submit.inputMode || submit.role !== 'button' || submit.actions.includes('upload')))) {
        throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'INVALID_TARGET')
      }
      return { target, username, submit }
    }
    return { target }
  }

  assertDocumentRevision(revision: number): void {
    this.#assertActive()
    if (revision !== this.#documentRevision)
      throw new SemanticBrowserDriverError('BROWSER_TARGET_STALE', 'DOCUMENT_CHANGED')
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

  get hasSensitiveInputs(): boolean {
    return this.#sensitiveInputs || this.hasProtectedPassword
  }

  didCommitNavigation(): void {
    this.#sensitiveInputs = true
    this.#passwordFields.clear()
  }

  invalidateDocument(preserveSemantic = false): void {
    this.#assertActive()
    if (this.#documentRevision >= Number.MAX_SAFE_INTEGER)
      throw new SemanticBrowserDriverError()
    this.#documentRevision += 1
    this.#contentReader.clear()
    this.#observations.clear(preserveSemantic)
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

  #ensureDebugger(): void {
    this.#connection.ensureAttached()
  }

  async #resolveClipRect(
    backendNodeId: number,
    viewport: { height: number, width: number, x: number, y: number } | undefined,
    zoom: number,
  ): Promise<{ height: number, width: number, x: number, y: number }> {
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
