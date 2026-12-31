import type {
  BrowserObservation,
  BrowserRecoveryAction,
} from '../../../shared/browser'
import type {
  BrowserAdapterIssueLeaseParams,
  BrowserAdapterLease,
} from '../../../shared/browser/browserAdapterProtocol'
import type { BrowserInteractionHandler } from '../../../shared/browser/browserInteraction'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import type { BrowserHost } from './BrowserHost'
import { Buffer } from 'node:buffer'
import {
  browserAcquireControlParamsSchema,
  browserAcquireControlResultSchema,
  browserActParamsSchema,
  browserActResultSchema,
  browserCancelParamsSchema,
  browserCloseResultSchema,
  browserErrorCodeSchema,
  browserFailureReasonSchema,
  browserFindSessionParamsSchema,
  browserObservationSchema,
  browserObserveParamsSchema,
  browserObserveResultSchema,
  browserOpenParamsSchema,
  browserOpenResultSchema,
  browserReadParamsSchema,
  browserReadResultSchema,
  browserReleaseControlParamsSchema,
  browserReleaseControlResultSchema,
  browserScreenshotReadParamsSchema,
  browserScreenshotReadResultSchema,
  browserSessionParamsSchema,
  browserStateResultSchema,
  browserValidateActionParamsSchema,
  browserValidateActionResultSchema,
} from '../../../shared/browser'
import {
  browserAdapterIssueLeaseParamsSchema,
  browserAdapterLeaseSchema,
} from '../../../shared/browser/browserAdapterProtocol'
import { browserInteractionResultSchema } from '../../../shared/browser/browserInteraction'
import { browserTabsResultSchema } from '../../../shared/browser/results'
import { browserWorkspaceParamsSchema } from '../../../shared/browser/session'
import { createHostNetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import { redactBrowserRuntimeUrl } from './browserPrivacy'
import { browserRecovery } from './browserRuntimeProjection'

interface BrowserResultSchema {
  parse: (value: unknown) => unknown
}

export interface RegisterBrowserHostRpcOptions {
  createAdapterLease?: (input: BrowserAdapterIssueLeaseParams, signal?: AbortSignal) => Promise<BrowserAdapterLease>
  getHost: () => BrowserHost | null
}

export function registerBrowserHostRpc(
  peer: RuntimeRpcPeerContract,
  options: RegisterBrowserHostRpcOptions,
): () => void {
  const interactions = (operationId?: string): BrowserInteractionHandler => async (message, signal) => {
    if (!operationId)
      return { kind: 'denied' }
    const reply = await peer.request('runtime.browser.interact', { operationId, message }, null, signal)
    const result = browserInteractionResultSchema.safeParse(reply)
    return result.success ? result.data : { kind: 'denied' }
  }
  const runtime = () => requireBrowserHost(options.getHost()).runtime
  const request = (requestId?: string, signal?: AbortSignal) => ({
    signal,
    authorize: createHostNetworkAuthorizer(peer, requestId, signal),
    interact: interactions(requestId),
  })
  const disposers = [
    peer.onRequest('host.browser.workspace', (params, signal, requestId) => {
      const input = browserWorkspaceParamsSchema.parse(params)
      const authorize = input.action === 'begin' && requestId
        ? createHostNetworkAuthorizer(peer, requestId)
        : input.action === 'claim' && input.target.browser ? createHostNetworkAuthorizer(peer, requestId, signal) : undefined
      return runBrowserHostOperation(
        () => runtime().workspace(input, authorize, signal),
        tabs => ({ ok: true, tabs }),
        browserTabsResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.open', async (params, signal, requestId) => {
      const input = browserOpenParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().open(input, request(requestId, signal)),
        result => ({ ok: true, ...result }),
        browserOpenResultSchema,
        'open_again',
      )
    }),
    peer.onRequest('host.browser.observe', async (params, signal, requestId) => {
      const input = browserObserveParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().observe(input, request(requestId, signal)),
        observation => ({
          observation: projectBrowserObservation(observation),
          ok: true,
        }),
        browserObserveResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.read', async (params, signal, requestId) => {
      const input = browserReadParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().read(input, request(requestId, signal)),
        content => ({ content, ok: true }),
        browserReadResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.readScreenshot', async (params) => {
      const input = browserScreenshotReadParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().readScreenshot(input),
        screenshot => ({ image: { data: Buffer.from(screenshot.bytes).toString('base64'), mimeType: screenshot.mimeType }, ok: true }),
        browserScreenshotReadResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.act', async (params, signal, requestId) => {
      const input = browserActParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().act(input, request(requestId, signal)),
        result => ({
          actionKind: result.actionKind,
          receipt: result.receipt,
          ...(result.outcome && { outcome: result.outcome }),
          observation: projectBrowserObservation(result.observation),
          ok: true,
          state: result.state,
        }),
        browserActResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.validateAction', async (params) => {
      const input = browserValidateActionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().validateAction(input),
        () => ({ ok: true }),
        browserValidateActionResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.acquireControl', async (params, signal) => {
      const input = browserAcquireControlParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().acquireControl(input, signal),
        lease => ({ lease, ok: true }),
        browserAcquireControlResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.releaseControl', async (params) => {
      const input = browserReleaseControlParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().releaseControl(input),
        () => ({ ok: true }),
        browserReleaseControlResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.getState', async (params) => {
      const input = browserSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().getState(input),
        state => ({ ok: true, state }),
        browserStateResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.findSession', async (params) => {
      const input = browserFindSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().findSession(input.conversationId, input.owner),
        state => ({ ok: true, state }),
        browserStateResultSchema,
        'open_again',
      )
    }),
    peer.onRequest('host.browser.close', async (params) => {
      const input = browserSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().close(input),
        () => ({ ok: true }),
        browserCloseResultSchema,
        null,
      )
    }),
    peer.onRequest('host.browser.cancel', async (params) => {
      const input = browserCancelParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => runtime().cancelExecution(input.conversationId, input.owner),
        () => ({ ok: true }),
        browserCloseResultSchema,
        null,
      )
    }),
    peer.onRequest('host.browser.createAdapterLease', async (params, signal) => {
      const input = browserAdapterIssueLeaseParamsSchema.parse(params)
      if (!options.createAdapterLease) {
        throw Object.assign(new Error('Browser adapter is unavailable'), {
          code: 'BROWSER_SESSION_NOT_FOUND',
        })
      }
      return browserAdapterLeaseSchema.parse(await options.createAdapterLease(input, signal))
    }),
  ]
  return () => {
    try {
      options.getHost()?.releaseRuntimeControl()
    }
    catch {}
    disposers.forEach(dispose => dispose())
  }
}

function projectBrowserObservation(
  observation: BrowserObservation,
) {
  return browserObservationSchema.parse({
    ...observation,
    url: redactBrowserRuntimeUrl(observation.url),
  })
}

async function runBrowserHostOperation<T>(
  operation: () => Promise<T> | T,
  success: (value: T) => unknown,
  schema: BrowserResultSchema,
  fallbackRecovery: BrowserRecoveryAction | null,
): Promise<unknown> {
  try {
    return schema.parse(success(await operation()))
  }
  catch (error) {
    const failure = browserFailure(error, fallbackRecovery)
    if (schema === browserActResultSchema) {
      const receipt = error instanceof Error && 'receipt' in error ? error.receipt : { effect: 'unknown' }
      return browserActResultSchema.parse({ ...failure, receipt })
    }
    return schema.parse(failure)
  }
}

function browserFailure(
  error: unknown,
  fallbackRecovery: BrowserRecoveryAction | null,
) {
  const parsedCode = browserErrorCodeSchema.safeParse(
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : null,
  )
  const code = parsedCode.success ? parsedCode.data : 'BROWSER_PAGE_FAILED'
  const parsedReason = browserFailureReasonSchema.safeParse(
    typeof error === 'object' && error !== null && 'reason' in error
      ? error.reason
      : null,
  )
  const reason = parsedReason.success ? parsedReason.data : null
  return {
    error: {
      code,
      reason,
      recovery: browserRecovery(code, fallbackRecovery),
    },
    ok: false,
  } as const
}

function requireBrowserHost(host: BrowserHost | null): BrowserHost {
  if (!host) {
    throw Object.assign(new Error('Browser host is unavailable'), {
      code: 'BROWSER_SESSION_NOT_FOUND',
    })
  }
  return host
}
