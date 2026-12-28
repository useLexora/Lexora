import type { BrowserAction } from '../../../shared/browser'
import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserActionContext, BrowserLiveTarget, BrowserPoint, BrowserTargetState } from './browserActionTarget'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { inspectTarget, protectedTarget, staleTarget } from './browserActionTarget'
import { cdpBoxModelSchema } from './browserCdpSchemas'

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

type PointerAction = Extract<BrowserAction, { kind: 'click' | 'clickAt' | 'dblclick' | 'download' | 'drag' | 'hover' | 'setChecked' }>

async function center(context: BrowserActionContext, target: BrowserLiveTarget): Promise<BrowserPoint> {
  context.assertCurrent()
  const { model: { border } } = cdpBoxModelSchema.parse(await context.connection.sendCommand('DOM.getBoxModel', {
    backendNodeId: target.backendDOMNodeId,
  }))
  return {
    x: (border[0] + border[2] + border[4] + border[6]) / 4,
    y: (border[1] + border[3] + border[5] + border[7]) / 4,
  }
}

function checkedReceipt(state: BrowserTargetState, desired: boolean): BrowserActionReceipt | undefined {
  if (state.checked === desired)
    return { effect: 'confirmed', evidence: ['checked'] }
  if (state.radio && !desired)
    return { effect: 'no-effect', evidence: ['blocked'] }
}

export async function executePointerAction(
  context: BrowserActionContext,
  action: PointerAction,
  target: BrowserLiveTarget,
  destination?: BrowserLiveTarget,
): Promise<BrowserActionReceipt> {
  const point = action.kind === 'clickAt' ? { x: action.x, y: action.y } : undefined
  const pointer = action.kind === 'click' || action.kind === 'clickAt' ? action : undefined
  const button = pointer?.button ?? 'left'
  const modifiers = pointer?.modifiers?.reduce((bits, key) => bits | MODIFIER_BITS[key], 0)
  const count = action.kind === 'dblclick' ? 2 : action.kind === 'clickAt' ? action.clickCount ?? 1 : 1
  const inspect = async (node: BrowserLiveTarget, at?: BrowserPoint, prepare = false) => {
    if (at && node.frameId !== context.mainFrameId) {
      context.assertCurrent()
      const hit = z.object({ frameId: z.string() }).parse(await context.connection.sendCommand('DOM.getNodeForLocation', {
        x: Math.floor(at.x),
        y: Math.floor(at.y),
      }))
      if (hit.frameId !== node.frameId)
        throw staleTarget('TARGET_COVERED')
    }
    const state = await inspectTarget(context, node, action, { pointer: true, point: at, prepare })
    if (button === 'middle' && (state.editable || state.valueField))
      throw protectedTarget()
    return state
  }
  const mouse = async (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', at: BrowserPoint, clickCount?: number) => {
    context.assertCurrent()
    await context.connection.sendCommand('Input.dispatchMouseEvent', {
      type,
      ...at,
      ...(modifiers ? { modifiers } : {}),
      ...(type === 'mouseMoved' ? clickCount ? { button: 'left', buttons: 1 } : {} : { button, clickCount }),
    })
  }

  const initial = await inspect(target, point, true)
  if (action.kind === 'setChecked') {
    const receipt = checkedReceipt(initial, action.checked)
    if (receipt)
      return receipt
  }
  if (destination)
    await inspect(destination, undefined, true)
  const start = point ?? await center(context, target)
  const end = destination ? await center(context, destination) : start
  if (destination)
    await inspect(destination, end)
  if (!point)
    await inspect(target, start)
  context.assertCurrent()
  context.showCursor({ ...start, kind: action.kind === 'hover' ? 'hover' : 'click' })
  if (action.kind === 'hover')
    context.dispatch()
  await mouse('mouseMoved', start)
  if (action.kind === 'hover')
    return { effect: 'dispatched', evidence: ['input-events'] }

  for (let index = 1; index <= count; index++) {
    const state = await inspect(target, start)
    if (action.kind === 'setChecked') {
      const receipt = checkedReceipt(state, action.checked)
      if (receipt)
        return receipt
    }
    if (destination)
      await inspect(destination, end)
    context.dispatch()
    await mouse('mousePressed', start, index)
    if (pointer?.holdMs) {
      await delay(pointer.holdMs)
      await inspect(target, start)
    }
    if (destination) {
      for (let step = 1; step <= 10; step++) {
        await mouse('mouseMoved', {
          x: start.x + (end.x - start.x) * step / 10,
          y: start.y + (end.y - start.y) * step / 10,
        }, index)
      }
      await inspect(destination, end)
      context.showCursor({ ...end, kind: 'click' })
    }
    await mouse('mouseReleased', end, index)
  }
  if (action.kind === 'setChecked') {
    await delay(60)
    const final = await inspectTarget(context, target, action)
    return final.checked === action.checked
      ? { effect: 'confirmed', evidence: ['checked'] }
      : { effect: 'no-effect', evidence: ['value-mismatch'] }
  }
  return { effect: 'dispatched', evidence: ['input-events'] }
}
