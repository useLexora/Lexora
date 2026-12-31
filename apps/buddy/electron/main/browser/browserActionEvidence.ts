import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserActionContext, BrowserLiveTarget } from './browserActionTarget'
import { cdpRuntimeResultSchema } from './browserCdpSchemas'

// A successful Input.* response only acknowledges CDP. In particular, an
// unmapped native surface may silently drop the event. Observe delivery in
// the target's isolated world, not via a page-writable global or synthetic click.
const WATCH_INPUT = `function (type, count) {
  const node = this instanceof Text ? this.parentElement : this
  let received = 0
  const observe = event => {
    if (event.isTrusted && event.composedPath().includes(node)) received++
  }
  const finish = () => {
    clearTimeout(timer)
    window.removeEventListener(type, observe, true)
    return received >= count
  }
  const timer = setTimeout(finish, 15000)
  window.addEventListener(type, observe, true)
  return { finish }
}`

export async function withInputEvidence(
  context: BrowserActionContext,
  target: BrowserLiveTarget,
  event: 'click' | 'mousedown' | 'mousemove' | 'keydown',
  count: number,
  perform: () => Promise<BrowserActionReceipt>,
): Promise<BrowserActionReceipt> {
  context.assertCurrent()
  const { session } = context
  const watch = cdpRuntimeResultSchema.parse(await session.sendCommand('Runtime.callFunctionOn', {
    objectId: target.objectId,
    functionDeclaration: WATCH_INPUT,
    arguments: [{ value: event }, { value: count }],
    silent: true,
  }))
  const objectId = watch.result.objectId
  let received = false
  let receipt: BrowserActionReceipt
  try {
    context.assertCurrent()
    receipt = await perform()
  }
  finally {
    if (typeof objectId === 'string' && !watch.exceptionDetails) {
      const result = await session.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.finish() }',
        returnByValue: true,
        silent: true,
      }).catch(() => undefined)
      const status = cdpRuntimeResultSchema.safeParse(result).data
      received = !status?.exceptionDetails && status?.result.value === true
      await session.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
    }
  }
  return receipt.effect === 'dispatched' && !received ? { effect: 'unknown' } : receipt
}
