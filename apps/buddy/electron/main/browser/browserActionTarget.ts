import type { BrowserAction, BrowserFailureReason } from '../../../shared/browser'
import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserDebugger } from './BrowserDebugger'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import type { BrowserCursorPoint } from './BrowserPageFeedback'
import { z } from 'zod'
import { browserTargetActionabilitySchema, cdpDescribeNodeSchema, cdpIsolatedWorldSchema, cdpLayoutMetricsSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { projectBrowserObservedValue } from './browserPrivacy'

export interface BrowserActionContext {
  connection: BrowserDebugger
  mainFrameId?: string
  assertCurrent: () => void
  dispatch: () => void
  isProtected: (backendNodeId: number) => boolean
  showCursor: (point: BrowserCursorPoint) => void
}

export interface BrowserLiveTarget extends SemanticBrowserTarget {
  objectId: string
}

export type BrowserPoint = Pick<BrowserCursorPoint, 'x' | 'y'>

const actionabilitySchema = browserTargetActionabilitySchema.extend({
  checked: z.union([z.boolean(), z.literal('mixed')]).optional(),
  radio: z.boolean().optional(),
  focused: z.boolean().optional(),
  needsScroll: z.boolean().optional(),
  valueField: z.boolean().optional(),
  maxLength: z.number().int().nonnegative().optional(),
})

export type BrowserTargetState = z.infer<typeof actionabilitySchema>

const OBJECT_GROUP = 'lexora-browser-action'
const ACTIVE_ELEMENT = `(() => {
  let node = document.activeElement
  while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement
  if (!node || node === document.body || node === document.documentElement || node.matches('iframe,frame,object,embed'))
    return null
  return node
})()`

const ACTIONABILITY = `async function (pointer, waitForStability, point) {
  const text = this instanceof Text ? this : null
  const element = text ? text.parentElement : this
  if (!(element instanceof Element) || !element.isConnected || element.ownerDocument !== document)
    return null
  const bounds = text ? document.createRange() : element
  if (text) bounds.selectNodeContents(text)
  const before = bounds.getBoundingClientRect()
  if (waitForStability) {
    await new Promise(resolve => {
      let frame
      const finish = () => {
        clearTimeout(timer)
        cancelAnimationFrame(frame)
        resolve()
      }
      const timer = setTimeout(finish, 100)
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(finish) })
    })
  }
  const after = bounds.getBoundingClientRect()
  const x = point && window === top ? point.x : after.left + after.width / 2
  const y = point && window === top ? point.y : after.top + after.height / 2
  const needsScroll = pointer && (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)
  let hit = pointer ? document.elementFromPoint(x, y) : element
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === hit) break
    hit = inner
  }
  let focused = true
  let current = element
  while (current) {
    const root = current.getRootNode()
    if (root.activeElement !== current) focused = false
    if (root.host) current = root.host
    else {
      const view = current.ownerDocument.defaultView
      if (view === top) break
      current = view?.frameElement
      if (!current) focused = false
    }
  }
  const covered = pointer && (!hit || (hit !== element && (!!text || !element.contains(hit))))
  const stable = Math.abs(before.left - after.left) <= 0.5 && Math.abs(before.top - after.top) <= 0.5
    && Math.abs(before.width - after.width) <= 0.5 && Math.abs(before.height - after.height) <= 0.5
  const control = hit?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"]')
    || hit?.closest('label')?.control || element
  const read = value => typeof value === 'string' ? value.slice(0, 1024) : ''
  const labels = 'labels' in control && control.labels
    ? Array.from(control.labels).slice(0, 16).map(label => label.textContent || '').join(' ') : ''
  const labelledBy = read(control.getAttribute('aria-labelledby')).split(/\\s+/).filter(Boolean).slice(0, 16)
    .map(id => control.getRootNode().getElementById(id)?.textContent || '').join(' ')
  const fieldMetadata = {
    ariaLabel: read(control.getAttribute('aria-label')),
    autocomplete: read(control.getAttribute('autocomplete')),
    id: read(control.id),
    label: read(labels + ' ' + labelledBy),
    name: read(control.getAttribute('name')),
    placeholder: read(control.getAttribute('placeholder')),
    type: read(control instanceof HTMLInputElement ? control.type : control.getAttribute('type')),
  }
  const disabled = Boolean(element.closest('[inert],[aria-disabled="true"]')) || element.matches(':disabled') || control.matches(':disabled')
  const readOnly = ('readOnly' in element && Boolean(element.readOnly)) || element.getAttribute('aria-readonly') === 'true'
  const editable = (element instanceof HTMLInputElement && ['text','search','url','tel','email','number'].includes(element.type))
    || element instanceof HTMLTextAreaElement || Boolean(element.isContentEditable)
  const role = element.getAttribute('role')
  let checked
  if (element instanceof HTMLInputElement && ['checkbox','radio'].includes(element.type))
    checked = element.indeterminate ? 'mixed' : element.checked
  else if (['checkbox','radio','switch','menuitemcheckbox','menuitemradio'].includes(role)) {
    const value = element.getAttribute('aria-checked')
    if (['true','false','mixed'].includes(value)) checked = value === 'mixed' ? 'mixed' : value === 'true'
  }
  return {
    connected: element.isConnected && element.ownerDocument === document && (!text || text.parentElement === element),
    covered, disabled, editable, fieldMetadata, focused, needsScroll, readOnly, stable,
    ...(element.maxLength >= 0 ? { maxLength: element.maxLength } : {}),
    ...(checked === undefined ? {} : { checked, radio: element.type === 'radio' || role === 'radio' || role === 'menuitemradio' }),
    valueField: Boolean(control.isContentEditable) || control.matches('input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"]'),
    focusable: focused || element.tabIndex >= 0 || editable || element instanceof HTMLButtonElement || element instanceof HTMLSelectElement || (element instanceof HTMLAnchorElement && Boolean(element.href)),
    selectable: element instanceof HTMLSelectElement,
    visible: element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) && after.width > 0 && after.height > 0,
  }
}`

export function staleTarget(reason: BrowserFailureReason = 'INVALID_TARGET') {
  return new BrowserHostError('BROWSER_TARGET_STALE', 'Browser target is no longer actionable', reason)
}

export function protectedTarget() {
  return new BrowserHostError('BROWSER_HUMAN_INPUT_REQUIRED', 'Browser input requires human control')
}

export async function callTarget(context: BrowserActionContext, objectId: string, functionDeclaration: string, ...args: unknown[]) {
  context.assertCurrent()
  const response = cdpRuntimeResultSchema.parse(await context.connection.sendCommand('Runtime.callFunctionOn', {
    objectId,
    arguments: args.map(value => ({ value })),
    functionDeclaration,
    returnByValue: true,
    awaitPromise: true,
    silent: true,
  }))
  context.assertCurrent()
  if (response.exceptionDetails)
    throw staleTarget('TARGET_DETACHED')
  return response.result.value
}

export async function withBrowserTarget(
  context: BrowserActionContext,
  target: SemanticBrowserTarget | undefined,
  frameId: string,
  action: BrowserAction,
  operation: (target: BrowserLiveTarget) => Promise<BrowserActionReceipt>,
): Promise<BrowserActionReceipt> {
  const { connection } = context
  context.assertCurrent()
  const { executionContextId } = cdpIsolatedWorldSchema.parse(await connection.sendCommand('Page.createIsolatedWorld', {
    frameId,
    worldName: 'lexora-browser-actions',
  }))
  let objectId: string | undefined
  try {
    context.assertCurrent()
    if (!target && action.kind === 'press') {
      const active = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.evaluate', {
        contextId: executionContextId,
        objectGroup: OBJECT_GROUP,
        expression: ACTIVE_ELEMENT,
        silent: true,
      }))
      if (active.exceptionDetails || typeof active.result.objectId !== 'string')
        throw new BrowserHostError('BROWSER_TARGET_REQUIRED', 'A focused browser target is required', 'TARGET_NOT_FOCUSABLE')
      objectId = active.result.objectId
      const { node } = cdpDescribeNodeSchema.parse(await connection.sendCommand('DOM.describeNode', { objectId, depth: 0 }))
      target = { backendDOMNodeId: node.backendNodeId, frameId, role: '', name: '', actions: [] }
    }
    if (!target && action.kind === 'clickAt') {
      const { cssVisualViewport } = cdpLayoutMetricsSchema.parse(await connection.sendCommand('Page.getLayoutMetrics'))
      const { x, y } = action
      if (!(x >= 0 && y >= 0 && x < cssVisualViewport.clientWidth && y < cssVisualViewport.clientHeight))
        throw staleTarget()
      const hit = z.object({ backendNodeId: z.number().int().positive(), frameId: z.string() }).parse(
        await connection.sendCommand('DOM.getNodeForLocation', { x: Math.floor(x), y: Math.floor(y) }),
      )
      if (hit.frameId !== frameId)
        throw staleTarget()
      target = { backendDOMNodeId: hit.backendNodeId, frameId, role: '', name: '', actions: [] }
    }
    if (!target)
      throw staleTarget()
    if (action.kind !== 'scroll' && context.isProtected(target.backendDOMNodeId))
      throw protectedTarget()
    if (!objectId) {
      context.assertCurrent()
      const resolved = await connection.sendCommand('DOM.resolveNode', {
        backendNodeId: target.backendDOMNodeId,
        executionContextId,
        objectGroup: OBJECT_GROUP,
      }).catch((error) => {
        if (error instanceof BrowserHostError)
          throw error
        throw staleTarget('TARGET_DETACHED')
      })
      objectId = cdpResolveNodeSchema.parse(resolved).object.objectId
    }
    context.assertCurrent()
    return await operation({ ...target, objectId })
  }
  finally {
    if (objectId)
      await connection.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
  }
}

function assertSafeField(target: BrowserLiveTarget, state: BrowserTargetState): void {
  const field = state.fieldMetadata
  if (field.type === 'file')
    throw staleTarget()
  const attributes = new Map([
    ['aria-label', field.ariaLabel],
    ['id', field.id],
    ['label', field.label],
    ['name', field.name],
    ['placeholder', field.placeholder],
    ['type', field.type],
  ])
  if (field.autocomplete)
    attributes.set('autocomplete', field.autocomplete)
  if (projectBrowserObservedValue({
    attributes,
    description: target.description ?? '',
    hasValue: false,
    name: target.name,
    protectedField: false,
    role: state.valueField || state.editable || field.type === 'password' ? 'textbox' : target.role,
    value: undefined,
  }).inputMode) {
    throw protectedTarget()
  }
}

export async function inspectTarget(
  context: BrowserActionContext,
  target: BrowserLiveTarget,
  action: BrowserAction,
  options: { pointer?: boolean, point?: BrowserPoint, prepare?: boolean } = {},
): Promise<BrowserTargetState> {
  const { pointer = false, prepare = false, point } = options
  const attempts = pointer && prepare ? 3 : 1
  let scrolled = false
  for (let attempt = 1; ; attempt++) {
    const result = await callTarget(context, target.objectId, ACTIONABILITY, pointer, pointer && prepare, point ?? null)
    const parsed = actionabilitySchema.safeParse(result)
    if (!parsed.success || !parsed.data.connected)
      throw staleTarget('TARGET_DETACHED')
    const state = parsed.data
    if (action.kind === 'scroll')
      return state
    assertSafeField(target, state)
    if (!state.visible)
      throw staleTarget('TARGET_NOT_VISIBLE')
    if (state.disabled)
      throw staleTarget('TARGET_DISABLED')
    if (pointer && state.needsScroll && !point && !scrolled && prepare && action.kind !== 'drag') {
      scrolled = true
      await context.connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendDOMNodeId })
      continue
    }
    if (pointer && !state.stable) {
      if (attempt < attempts)
        continue
      throw staleTarget('TARGET_UNSTABLE')
    }
    if (pointer && (state.covered || state.needsScroll))
      throw staleTarget('TARGET_COVERED')
    if (action.kind === 'fill' || action.kind === 'type') {
      if (state.readOnly)
        throw staleTarget('TARGET_READ_ONLY')
      if (!state.editable)
        throw staleTarget('TARGET_NOT_EDITABLE')
    }
    if (action.kind === 'press') {
      if (!state.focusable)
        throw staleTarget('TARGET_NOT_FOCUSABLE')
      if (action.modifiers?.some(key => key === 'Control' || key === 'Meta') && (!state.editable || state.readOnly))
        throw staleTarget('TARGET_NOT_EDITABLE')
    }
    if (action.kind === 'select' && !state.selectable)
      throw staleTarget('TARGET_NOT_SELECTABLE')
    if (action.kind === 'setChecked' && (state.readOnly || state.checked === undefined))
      throw staleTarget(state.readOnly ? 'TARGET_READ_ONLY' : 'INVALID_TARGET')
    return state
  }
}
