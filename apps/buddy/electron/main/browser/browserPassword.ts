import type { BrowserDebugger } from './BrowserDebugger'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import { cdpIsolatedWorldSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'

const PASSWORD_FIELD = `function(origin, password) {
  if (window !== top || location.origin !== origin || !(this instanceof HTMLInputElement)
    || this.ownerDocument !== document || !this.isConnected || this.type !== 'password'
    || this.value || this.readOnly || this.matches(':disabled') || this.closest('[inert]')
    || this.getAttribute('aria-disabled') === 'true' || this.getAttribute('aria-readonly') === 'true'
    || /\\b(?:new-password|one-time-code|cc-\\w+)\\b/i.test(this.autocomplete)
    || !this.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
    return false
  const rect = this.getBoundingClientRect()
  if (!rect.width || !rect.height || document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== this)
    return false
  if (password !== null) {
    this.value = password
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    this.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return true
}`

export async function fillBrowserPassword(
  connection: BrowserDebugger,
  target: SemanticBrowserTarget,
  origin: string,
  request: () => Promise<string | null>,
  assertCurrent: () => void,
): Promise<void> {
  const { executionContextId } = cdpIsolatedWorldSchema.parse(
    await connection.sendCommand('Page.createIsolatedWorld', {
      frameId: target.frameId,
      worldName: 'lexora-browser-password',
    }),
  )
  const backendNodeId = target.backendDOMNodeId
  const { object: { objectId } } = cdpResolveNodeSchema.parse(
    await connection.sendCommand('DOM.resolveNode', { backendNodeId, executionContextId }),
  )
  const checkAndFill = async (password: string | null) => {
    assertCurrent()
    const result = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: PASSWORD_FIELD,
      arguments: [{ value: origin }, { value: password }],
      returnByValue: true,
      silent: true,
    }))
    if (result.exceptionDetails || result.result.value !== true)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Password field is no longer available', 'INVALID_TARGET')
  }
  try {
    assertCurrent()
    await connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId })
    await checkAndFill(null)
    assertCurrent()
    const password = await request()
    assertCurrent()
    if (password === null)
      throw new BrowserHostError('BROWSER_PASSWORD_CANCELLED', 'Password request cancelled')
    await checkAndFill(password)
  }
  finally {
    await connection.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
  }
}
