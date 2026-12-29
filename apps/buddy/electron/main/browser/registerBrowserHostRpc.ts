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
import { BrowserHostError } from './BrowserHostError'
import { redactBrowserRuntimeUrl } from './browserPrivacy'
import { browserRecovery, projectBrowserState } from './browserRuntimeProjection'

function releaseOpenControl(host: BrowserHost, lease: Parameters<BrowserHost['releaseControl']>[0]): void {
  try {
    host.releaseControl(lease)
  }
  catch (error) {
    if (!(error instanceof BrowserHostError) || !['BROWSER_CONTROL_REQUIRED', 'BROWSER_USER_CONTROLLED', 'BROWSER_TARGET_STALE', 'BROWSER_SESSION_NOT_FOUND'].includes(error.code))
      throw error
  }
}

interface BrowserResultSchema {
  parse: (value: unknown) => unknown
}

export interface RegisterBrowserHostRpcOptions {
  createAdapterLease?: (input: BrowserAdapterIssueLeaseParams) => BrowserAdapterLease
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
  const disposers = [
    peer.onRequest('host.browser.workspace', (params, signal, requestId) => {
      const input = browserWorkspaceParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => {
          const host = requireBrowserHost(options.getHost())
          signal?.throwIfAborted()
          return host.workspace(input, input.action === 'begin' && requestId ? createHostNetworkAuthorizer(peer, requestId) : undefined)
        },
        tabs => ({ ok: true, tabs }),
        browserTabsResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.open', async (params, signal, requestId) => {
      const input = browserOpenParamsSchema.parse(params)
      return runBrowserHostOperation(
        async () => {
          signal?.throwIfAborted()
          const host = requireBrowserHost(options.getHost())
          const session = host.ensureAgentSession(input.conversationId, input.owner)
          const until = await host.withNetworkAuthorization(session.sessionId, createHostNetworkAuthorizer(peer, requestId, signal), signal, async () => {
            const lease = host.acquireControl({ owner: input.owner, sessionId: session.sessionId, pageId: session.pageId })
            const assertControl = () => host.assertControl(lease)
            try {
              await (input.target.kind === 'url'
                ? host.navigate(session.sessionId, input.target.url, 'document-ready', assertControl)
                : host.openLocalFile(session.sessionId, {
                    entryPath: input.target.entryPath,
                    rootPath: input.target.rootPath,
                  }, 'document-ready', assertControl))
              assertControl()
              const until = input.until ? await host.waitFor(session.sessionId, input.until) : undefined
              assertControl()
              return until
            }
            finally {
              releaseOpenControl(host, lease)
            }
          }, interactions(requestId))
          return { state: host.getState(session.sessionId), ...(input.until ? { until } : {}) }
        },
        result => ({
          ok: true,
          state: projectBrowserState(result.state),
          ...(result.until ? { until: result.until } : {}),
        }),
        browserOpenResultSchema,
        'open_again',
      )
    }),
    peer.onRequest('host.browser.observe', async (params, signal, requestId) => {
      const input = browserObserveParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => {
          const host = requireBrowserHost(options.getHost())
          host.assertOwner(input.sessionId, input.owner)
          return host.withNetworkAuthorization(input.sessionId, createHostNetworkAuthorizer(peer, requestId, signal), signal, () => host.observe(input))
        },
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
        () => {
          const host = requireBrowserHost(options.getHost())
          host.assertOwner(input.sessionId, input.owner)
          return host.withNetworkAuthorization(input.sessionId, createHostNetworkAuthorizer(peer, requestId, signal), signal, () => host.read(input))
        },
        content => ({ content, ok: true }),
        browserReadResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.readScreenshot', async (params) => {
      const input = browserScreenshotReadParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).readScreenshot(input),
        screenshot => ({ image: { data: Buffer.from(screenshot.bytes).toString('base64'), mimeType: screenshot.mimeType }, ok: true }),
        browserScreenshotReadResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.act', async (params, signal, requestId) => {
      const input = browserActParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => {
          const host = requireBrowserHost(options.getHost())
          host.assertOwner(input.sessionId, input.owner)
          return host.withNetworkAuthorization(input.sessionId, createHostNetworkAuthorizer(peer, requestId, signal), signal, () => host.act(input, signal), interactions(requestId))
        },
        result => ({
          actionKind: result.actionKind,
          receipt: result.receipt,
          ...(result.outcome && { outcome: result.outcome }),
          observation: projectBrowserObservation(result.observation),
          ok: true,
          state: projectBrowserState(result.state),
        }),
        browserActResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.validateAction', async (params) => {
      const input = browserValidateActionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).validateAction(input),
        () => ({ ok: true }),
        browserValidateActionResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.acquireControl', async (params) => {
      const input = browserAcquireControlParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).acquireControl(input),
        lease => ({ lease, ok: true }),
        browserAcquireControlResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.releaseControl', async (params) => {
      const input = browserReleaseControlParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).releaseControl(input),
        () => ({ ok: true }),
        browserReleaseControlResultSchema,
        'list_tabs',
      )
    }),
    peer.onRequest('host.browser.getState', async (params) => {
      const input = browserSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).getRuntimeState(input.sessionId, input.owner),
        state => ({ ok: true, state: projectBrowserState(state) }),
        browserStateResultSchema,
        'read_again',
      )
    }),
    peer.onRequest('host.browser.findSession', async (params) => {
      const input = browserFindSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => {
          const host = requireBrowserHost(options.getHost())
          const state = host.findAgentSession(input.conversationId, input.owner)
          if (!state)
            throw new BrowserHostError(input.owner.tabId ? 'BROWSER_TAB_GONE' : 'BROWSER_SESSION_NOT_FOUND', 'Browser session is unavailable')
          host.assertOwner(state.sessionId, input.owner)
          return state
        },
        state => ({ ok: true, state: projectBrowserState(state) }),
        browserStateResultSchema,
        'open_again',
      )
    }),
    peer.onRequest('host.browser.close', async (params) => {
      const input = browserSessionParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => {
          const host = requireBrowserHost(options.getHost())
          host.assertOwner(input.sessionId, input.owner)
          if (!host.getGuestDescriptor(input.sessionId).owner)
            throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'The user owns this tab')
          return host.close(input.sessionId)
        },
        () => ({ ok: true }),
        browserCloseResultSchema,
        null,
      )
    }),
    peer.onRequest('host.browser.cancel', async (params) => {
      const input = browserCancelParamsSchema.parse(params)
      return runBrowserHostOperation(
        () => requireBrowserHost(options.getHost()).cancelExecution(input.conversationId, input.owner),
        () => ({ ok: true }),
        browserCloseResultSchema,
        null,
      )
    }),
    peer.onRequest('host.browser.createAdapterLease', (params) => {
      const input = browserAdapterIssueLeaseParamsSchema.parse(params)
      if (!options.createAdapterLease) {
        throw Object.assign(new Error('Browser adapter is unavailable'), {
          code: 'BROWSER_SESSION_NOT_FOUND',
        })
      }
      return browserAdapterLeaseSchema.parse(options.createAdapterLease(input))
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
