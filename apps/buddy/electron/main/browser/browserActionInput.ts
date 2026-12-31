import type { KeyboardInputEvent } from 'electron'
import type { BrowserAction } from '../../../shared/browser'
import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserActionContext, BrowserLiveTarget } from './browserActionTarget'
import { setTimeout as delay } from 'node:timers/promises'
import { BROWSER_PRESS_KEYS } from '../../../shared/browser/primitives'
import { withInputEvidence } from './browserActionEvidence'
import { callTarget, inspectTarget, staleTarget } from './browserActionTarget'
import { cdpLayoutMetricsSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'

export interface BrowserInputPage {
  insertText: (text: string) => Promise<void>
  sendInputEvent: (event: KeyboardInputEvent) => void
}

type PressAction = Extract<BrowserAction, { kind: 'press' }>
type TextAction = Extract<BrowserAction, { kind: 'fill' | 'type' }>
type ScrollAction = Extract<BrowserAction, { kind: 'scroll' }>
const KEY_MODIFIERS = { Shift: 'shift', Control: 'control', Alt: 'alt', Meta: 'meta' } as const
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }
const VIRTUAL_KEYS: Record<PressAction['key'], number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  a: 65,
  y: 89,
  z: 90,
}

const PREPARE_TEXT = `function (text, replace) {
  if (!this.isConnected || this.getRootNode().activeElement !== this) return null
  const rich = this.isContentEditable
  const normalize = value => rich ? value.replace(/\\u00a0/g, ' ').replace(/\\r\\n?/g, '\\n') : value
  const read = () => normalize(rich ? this.innerText : this.value)
  const before = read()
  let prefix = ''
  let suffix = ''
  if (!replace) {
    if (rich) {
      const selection = document.getSelection()
      if (!selection?.rangeCount) return null
      const range = selection.getRangeAt(0)
      if (!this.contains(range.startContainer) || !this.contains(range.endContainer)) return null
      const left = document.createRange()
      left.selectNodeContents(this)
      left.setEnd(range.startContainer, range.startOffset)
      const right = document.createRange()
      right.selectNodeContents(this)
      right.setStart(range.endContainer, range.endOffset)
      prefix = normalize(left.toString())
      suffix = normalize(right.toString())
    } else {
      prefix = before.slice(0, this.selectionStart ?? before.length)
      suffix = before.slice(this.selectionEnd ?? before.length)
    }
  }
  if (!rich && this.maxLength >= 0 && prefix.length + text.length + suffix.length > this.maxLength)
    return false
  if (replace) {
    if (rich) {
      const range = document.createRange()
      range.selectNodeContents(this)
      const selection = document.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      this.select()
    }
  }
  return {
    status: length => {
      if (!this.isConnected || this.ownerDocument !== document) return 'detached'
      const actual = read()
      if (actual === prefix + normalize(text.slice(0, length)) + suffix) return 'matched'
      return actual === before ? 'unchanged' : 'mismatch'
    },
  }
}`

const SELECT = `function (values, by, apply) {
  if (!(this instanceof HTMLSelectElement) || !this.isConnected || this.matches(':disabled')
    || (!this.multiple && values.length !== 1)) return 'invalid'
  const options = Array.from(this.options)
  const visibleLabel = option => {
    for (let node = option; node && node !== this; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    }
    return true
  }
  const requested = values.map(value => {
    if (by !== 'label') return options.find(option => option.value === value && !option.matches(':disabled'))
    const matches = options.filter(option => option.label === value && visibleLabel(option))
    return matches.length === 1 && !matches[0].matches(':disabled') ? matches[0] : null
  })
  if (requested.some(option => !option)) return 'invalid'
  const selected = new Set(requested)
  if (options.every(option => option.selected === selected.has(option))) return 'matched'
  if (!apply) return 'different'
  if (this.multiple) {
    for (const option of options) option.selected = selected.has(option)
  } else {
    this.selectedIndex = requested[0].index
  }
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return 'applied'
}`

const SCROLL = `async function (horizontal, sign, amount) {
  if (!this.isConnected) return 'detached'
  let node = this instanceof Element ? this : this.parentElement
  while (node) {
    const style = getComputedStyle(node)
    const scrollable = horizontal ? node.scrollWidth > node.clientWidth : node.scrollHeight > node.clientHeight
    if (scrollable && /^(auto|scroll|overlay)$/.test(horizontal ? style.overflowX : style.overflowY)) break
    node = node.parentElement || node.getRootNode().host
  }
  const target = node || document.scrollingElement
  if (!target) return 'detached'
  const extent = horizontal ? target.clientWidth : target.clientHeight
  const delta = sign * (typeof amount === 'number' ? amount : extent * (amount === 'page' ? 1 : 0.5))
  const read = () => horizontal ? target.scrollLeft : target.scrollTop
  const before = read()
  target.scrollBy({ behavior: 'instant', left: horizontal ? delta : 0, top: horizontal ? 0 : delta })
  await new Promise(resolve => setTimeout(resolve, 60))
  return this.isConnected && target.isConnected ? (read() - before) * sign : 'detached'
}`

export function validateBrowserPress(action: PressAction) {
  const { key, modifiers = [] } = action
  const command = modifiers.includes('Control') || modifiers.includes('Meta')
  const shift = modifiers.includes('Shift')
  const alt = modifiers.includes('Alt')
  if (!BROWSER_PRESS_KEYS.includes(key) || modifiers.some(key => !Object.hasOwn(KEY_MODIFIERS, key))
    || (modifiers.includes('Control') && modifiers.includes('Meta')) || (shift && key === 'Delete')) {
    throw staleTarget()
  }
  if (alt) {
    if (!command && action.ref && (key === 'ArrowUp' || key === 'ArrowDown'))
      return
    throw staleTarget()
  }
  if (command) {
    if (action.ref && (key.startsWith('Arrow') || key === 'Home' || key === 'End'
      || key === 'z' || (!shift && (key === 'a' || key === 'y' || key === 'Enter')))) {
      return
    }
    throw staleTarget()
  }
  if (key.length === 1)
    throw staleTarget()
}

export async function executeKeyboardAction(
  context: BrowserActionContext,
  page: BrowserInputPage | undefined,
  target: BrowserLiveTarget,
  action: PressAction | TextAction,
): Promise<BrowserActionReceipt> {
  const state = await inspectTarget(context, target, action)
  if (action.kind === 'fill' && state.maxLength !== undefined && action.text.length > state.maxLength)
    return { effect: 'no-effect', evidence: ['value-mismatch'] }
  if (!state.focused) {
    if (action.kind === 'press' && !action.ref)
      throw staleTarget('TARGET_NOT_FOCUSABLE')
    context.dispatch()
    await context.session.sendCommand('DOM.focus', { backendNodeId: target.backendDOMNodeId })
  }
  const focused = async () => {
    const live = await inspectTarget(context, target, action)
    if (!live.focused)
      throw staleTarget('TARGET_NOT_FOCUSABLE')
  }
  const press = async (key: PressAction['key'], modifiers?: PressAction['modifiers']) => {
    const keyCode = key.startsWith('Arrow') ? key.slice(5) : key
    const flags = modifiers?.map(key => KEY_MODIFIERS[key])
    const send = async (type: KeyboardInputEvent['type'], code: string) => {
      context.dispatch()
      if (page) {
        context.connection.sendKeyInput(() => page.sendInputEvent({ type, keyCode: code, ...(flags ? { modifiers: flags } : {}) }))
        return
      }
      await context.session.sendCommand('Input.dispatchKeyEvent', {
        type: type === 'keyDown' ? 'rawKeyDown' : type,
        key: key === 'Space' ? ' ' : key,
        code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
        windowsVirtualKeyCode: VIRTUAL_KEYS[key],
        modifiers: modifiers?.reduce((bits, flag) => bits | MODIFIER_BITS[flag], 0) ?? 0,
        ...(type === 'char' ? { text: code } : {}),
      })
    }
    await focused()
    await send('keyDown', keyCode)
    if ((key === 'Space' || key === 'Enter') && !flags?.some(flag => flag !== 'shift')) {
      await focused()
      await send('char', key === 'Space' ? ' ' : '\r')
    }
    if ((await inspectTarget(context, target, action)).focused)
      await send('keyUp', keyCode)
  }
  if (action.kind === 'press') {
    return withInputEvidence(context, target, 'keydown', 1, async () => {
      await press(action.key, action.modifiers)
      return { effect: 'dispatched', evidence: ['input-events'] }
    })
  }

  await focused()
  if (action.kind === 'fill')
    context.dispatch()
  const prepared = cdpRuntimeResultSchema.parse(await context.session.sendCommand('Runtime.callFunctionOn', {
    objectId: target.objectId,
    functionDeclaration: PREPARE_TEXT,
    arguments: [{ value: action.text }, { value: action.kind === 'fill' }],
    silent: true,
  }))
  if (!prepared.exceptionDetails && prepared.result.value === false)
    return { effect: 'no-effect', evidence: ['value-mismatch'] }
  const checkId = prepared.result.objectId
  if (prepared.exceptionDetails || typeof checkId !== 'string')
    throw staleTarget('TARGET_NOT_EDITABLE')
  try {
    const verify = async (length: number): Promise<BrowserActionReceipt> => {
      const status = await callTarget(context, checkId, 'function(length) { return this.status(length) }', length)
      if (status === 'matched')
        return { effect: 'confirmed', evidence: ['value-matched'] }
      if (status === 'detached')
        return { effect: 'unknown', evidence: ['page-changed'] }
      return { effect: status === 'unchanged' ? 'no-effect' : 'unknown', evidence: ['value-mismatch'] }
    }
    if (!action.text) {
      await press('Backspace')
    }
    else {
      const slowly = action.kind === 'type' && action.slowly
      const chunks = slowly ? [...action.text] : [action.text]
      let length = 0
      for (const chunk of chunks) {
        if (length) {
          await delay(35)
          const partial = await verify(length)
          if (partial.effect !== 'confirmed')
            return partial
        }
        await focused()
        context.dispatch()
        const key = slowly && !/\p{Cc}/u.test(chunk) ? chunk : undefined
        if (key) {
          await context.session.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key })
          await focused()
        }
        context.assertCurrent()
        if (page)
          await page.insertText(chunk)
        else
          await context.session.sendCommand('Input.insertText', { text: chunk })
        if (key) {
          await focused()
          await context.session.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key })
        }
        length += chunk.length
      }
    }
    await delay(150)
    return await verify(action.text.length)
  }
  finally {
    await context.session.sendCommand('Runtime.releaseObject', { objectId: checkId }).catch(() => {})
  }
}

export async function executeSelectAction(
  context: BrowserActionContext,
  target: BrowserLiveTarget,
  action: Extract<BrowserAction, { kind: 'select' }>,
): Promise<BrowserActionReceipt> {
  await inspectTarget(context, target, action)
  const select = (apply: boolean) => callTarget(context, target.objectId, SELECT, action.values, action.by ?? 'value', apply)
  const initial = await select(false)
  if (initial === 'matched')
    return { effect: 'confirmed', evidence: ['selection'] }
  if (initial !== 'different')
    throw staleTarget('TARGET_NOT_SELECTABLE')
  context.dispatch()
  const result = await select(true)
  if (result !== 'applied' && result !== 'matched')
    throw staleTarget('TARGET_NOT_SELECTABLE')
  await delay(60)
  const final = await select(false)
  if (final === 'matched')
    return { effect: 'confirmed', evidence: ['selection'] }
  return final === 'different'
    ? { effect: 'no-effect', evidence: ['value-mismatch'] }
    : { effect: 'unknown', evidence: ['page-changed'] }
}

export async function executeScrollAction(
  context: BrowserActionContext,
  action: ScrollAction,
  target?: BrowserLiveTarget,
): Promise<BrowserActionReceipt> {
  const { direction, amount } = action
  const horizontal = direction === 'left' || direction === 'right'
  const sign = direction === 'left' || direction === 'up' ? -1 : 1
  let distance: unknown
  if (target) {
    await inspectTarget(context, target, action)
    context.dispatch()
    distance = await callTarget(context, target.objectId, SCROLL, horizontal, sign, amount)
  }
  else {
    const viewport = async () => cdpLayoutMetricsSchema.parse(await context.connection.sendCommand('Page.getLayoutMetrics')).cssVisualViewport
    const before = await viewport()
    const extent = horizontal ? before.clientWidth : before.clientHeight
    const delta = sign * (typeof amount === 'number' ? amount : extent * (amount === 'page' ? 1 : 0.5))
    const point = { x: before.clientWidth / 2, y: before.clientHeight / 2 }
    context.assertCurrent()
    context.showCursor({ kind: 'scroll', ...point })
    context.dispatch()
    await context.connection.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      ...point,
      deltaX: horizontal ? delta : 0,
      deltaY: horizontal ? 0 : delta,
    })
    await delay(90)
    context.assertCurrent()
    const after = await viewport()
    context.assertCurrent()
    distance = sign * (horizontal ? after.pageX - before.pageX : after.pageY - before.pageY)
  }
  if (typeof distance !== 'number' || distance < 0)
    return { effect: 'unknown', evidence: ['page-changed'] }
  return distance > 0 ? { effect: 'confirmed', evidence: ['scrolled'] } : { effect: 'no-effect' }
}
