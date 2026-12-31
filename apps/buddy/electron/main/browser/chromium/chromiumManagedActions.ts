import type { BrowserDebugger } from '../BrowserDebugger'
import type { BrowserBackendCapabilities, BrowserBackendContext, BrowserBackendPage, BrowserBackendTarget } from '../runtime/BrowserBackend'
import type { SemanticBrowserDriver } from '../SemanticBrowserDriver'
import { z } from 'zod'
import { BrowserHostError } from '../BrowserHostError'
import { webUrl } from './chromiumConsent'

export const managedCapabilities: BrowserBackendCapabilities = {
  actions: ['navigate', 'click', 'fill', 'type', 'press', 'select', 'setChecked', 'scroll'],
  read: ['text', 'links', 'tables'],
  ephemeral: true,
  network: true,
  screenshot: true,
}

const navigated = z.object({
  frameId: z.string(),
  loaderId: z.string().optional(),
  errorText: z.string().optional(),
  isDownload: z.boolean().optional(),
})

function unsupported(): never {
  throw new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'The temporary browser only supports navigation and ordinary page input.')
}

/** This surface is installed only on a new isolated instance with the GET bridge enabled. */
export function managedActions(
  connection: BrowserDebugger,
  driver: SemanticBrowserDriver,
  assertCurrent: (context: BrowserBackendContext) => BrowserBackendTarget,
  frameId: string,
  refreshTitle: (context: BrowserBackendContext) => Promise<void>,
): Required<Pick<BrowserBackendPage, 'navigate' | 'validateAction' | 'act'>> {
  // An aborted in-flight action must not keep a page running on the turn's
  // background network permission. Normal lease release happens after this scope.
  const stop = () => connection.dispose()
  const navigate: NonNullable<BrowserBackendPage['navigate']> = async (url, context, until) => {
    const destination = webUrl(url)
    if (until || !destination)
      unsupported()
    const before = assertCurrent(context)
    const ready = Promise.withResolvers<void>()
    let result: z.infer<typeof navigated> | undefined
    let loaded: string | undefined
    let withinDocument = false
    // The renderer may publish DOMContentLoaded before Page.navigate returns.
    // Never use an unscoped domContentEventFired from the previous loader.
    const checkReady = () => {
      if (result && (result.loaderId ? loaded === result.loaderId : withinDocument))
        ready.resolve()
    }
    const unsubscribe = connection.subscribe((method, params, child) => {
      if (child || params.frameId !== frameId)
        return
      if (method === 'Page.lifecycleEvent' && params.name === 'DOMContentLoaded' && typeof params.loaderId === 'string')
        loaded = params.loaderId
      else if (method === 'Page.navigatedWithinDocument')
        withinDocument = true
      else
        return
      checkReady()
    })
    context.signal.addEventListener('abort', stop, { once: true })
    try {
      context.onDispatch()
      result = navigated.parse(await connection.sendCommand('Page.navigate', { url, frameId }))
      if (result.errorText || result.isDownload || result.frameId !== frameId)
        throw new BrowserHostError('BROWSER_NAVIGATION_BLOCKED', 'The isolated browser could not load the requested document.')
      checkReady()
      await connection.run(() => ready.promise)
      const current = assertCurrent(context)
      if (current.url === 'about:blank' || current.documentId !== (result.loaderId ?? before.documentId)
        || (!result.loaderId && current.url !== destination.href)) {
        throw new BrowserHostError('BROWSER_TARGET_STALE', 'Navigation did not commit the requested document.')
      }
      await refreshTitle(context)
      return undefined
    }
    finally {
      context.signal.removeEventListener('abort', stop)
      unsubscribe?.()
    }
  }
  const validateAction: NonNullable<BrowserBackendPage['validateAction']> = (input, context) => {
    assertCurrent(context)
    const { action } = input
    if (!managedCapabilities.actions.includes(action.kind) || (input.frameId && input.frameId !== frameId))
      unsupported()
    if (action.kind === 'click' && ((action.button && action.button !== 'left') || action.modifiers))
      unsupported()
    if (action.kind === 'press' && (!action.ref || action.modifiers))
      unsupported()
    if (action.kind === 'navigate' && !webUrl(action.url))
      unsupported()
    driver.validateAction(input)
  }
  return {
    navigate,
    validateAction,
    async act(input, context) {
      await validateAction(input, context)
      if (input.action.kind === 'navigate') {
        await context.authorize(input.action.url, 'access', context.signal)
        assertCurrent(context)
        driver.validateAction(input)
        await navigate(input.action.url, context)
        return { receipt: { effect: 'confirmed', evidence: ['navigation'] } }
      }
      assertCurrent(context)
      context.signal.addEventListener('abort', stop, { once: true })
      try {
        const receipt = await driver.executeAction(input, () => assertCurrent(context), context.onDispatch)
        assertCurrent(context)
        return { receipt }
      }
      finally {
        context.signal.removeEventListener('abort', stop)
      }
    },
  }
}
