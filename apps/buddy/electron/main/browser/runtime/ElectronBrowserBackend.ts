import type { BrowserAcquireControlParams, BrowserControlLease } from '../../../../shared/browser'
import type { BrowserHost } from '../BrowserHost'
import type { BrowserBackendCapabilities } from './BrowserBackend'
import type { BrowserExecutionPage } from './BrowserExecution'
import { BROWSER_ACTION_KINDS } from '../../../../shared/browser'
import { browserReadModeSchema } from '../../../../shared/browser/reading'
import { BrowserHostError } from '../BrowserHostError'
import { projectBrowserState } from '../browserRuntimeProjection'
import { stale } from './BrowserExecution'

const capabilities: BrowserBackendCapabilities = {
  actions: BROWSER_ACTION_KINDS,
  read: browserReadModeSchema.options,
  network: true,
  screenshot: true,
  fullPage: true,
}

/** Electron owns guest attachment, presentation and the existing request/credential guards. */
export function electronBrowserPage(host: BrowserHost, input: BrowserAcquireControlParams): BrowserExecutionPage {
  const { sessionId, pageId, owner } = input
  const assertCurrent = () => host.assertOwner(sessionId, owner)
  assertCurrent()
  let acquired: BrowserControlLease | undefined
  return {
    backend: {
      capabilities,
      state: () => {
        const state = host.getRuntimeState(sessionId, owner)
        if (state.pageId !== pageId)
          stale()
        return {
          instanceId: 'builtin',
          generation: 0,
          tabId: sessionId,
          documentId: `${pageId}:${state.documentVersion ?? 0}`,
          url: state.url,
          title: state.title,
          visible: state.visible,
        }
      },
      acquire: () => {
        const lease = host.acquireControl(input)
        acquired = lease
        return {
          assertCurrent: () => host.assertControl(lease),
          release: () => {
            host.releaseControl(lease)
          },
        }
      },
      navigate: async (url, context, until) => {
        await host.navigate(sessionId, url, 'document-ready', context.assertCurrent)
        context.assertCurrent()
        return until && host.waitFor(sessionId, until)
      },
      observe: params => host.observe(params),
      read: params => host.read(params),
      readScreenshot: params => host.readScreenshot(params),
      validateAction: params => host.validateAction(params),
      act: (params, context) => host.act(params, context.signal, context.onDispatch),
      invalidate: () => host.invalidatePage(sessionId, pageId),
      detach: () => host.releasePageBinding(sessionId, pageId, owner),
    },
    context: request => ({
      sessionId,
      pageId,
      signal: request?.signal ?? new AbortController().signal,
      authorize: request?.authorize ?? (async () => { throw new BrowserHostError('BROWSER_PERMISSION_DENIED', 'Network access was not requested') }),
      assertCurrent: () => {
        request?.signal?.throwIfAborted()
        assertCurrent()
      },
      onDispatch: assertCurrent,
      revoke: () => host.takeControl(sessionId),
    }),
    state: () => projectBrowserState(host.getRuntimeState(sessionId, owner)),
    controlEpoch: () => acquired?.controlEpoch ?? stale(),
    onReleaseFailure: () => host.invalidatePage(sessionId, pageId, acquired?.controlEpoch),
    withNetwork: (request, run) => host.withNetworkAuthorization(sessionId, request.authorize, request.signal, run, request.interact),
  }
}
