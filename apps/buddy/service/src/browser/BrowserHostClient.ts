import type {
  BrowserAcquireControlParams,
  BrowserAcquireControlResult,
  BrowserActParams,
  BrowserActResult,
  BrowserCloseResult,
  BrowserObserveParams,
  BrowserObserveResult,
  BrowserOpenResult,
  BrowserPageOwner,
  BrowserReadParams,
  BrowserReadResult,
  BrowserReleaseControlParams,
  BrowserReleaseControlResult,
  BrowserScreenshotReadParams,
  BrowserScreenshotReadResult,
  BrowserSelector,
  BrowserStateResult,
  BrowserValidateActionParams,
  BrowserValidateActionResult,
  BrowserWaitSpec,
} from '../../../shared/browser'
import type {
  BrowserAdapterIssueLeaseParams,
  BrowserAdapterLease,
} from '../../../shared/browser/browserAdapterProtocol'
import type { BrowserWorkspaceParams } from '../../../shared/browser/session'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import {
  browserAcquireControlParamsSchema,
  browserAcquireControlResultSchema,
  browserActParamsSchema,
  browserActResultSchema,
  browserCancelParamsSchema,
  browserCloseResultSchema,
  browserFindSessionParamsSchema,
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
import { browserTabsResultSchema } from '../../../shared/browser/results'
import { browserWorkspaceParamsSchema } from '../../../shared/browser/session'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { beginNetworkRequest, registerTurnNetworkAuthorization, requestWithNetworkAuthorization } from '../network/networkAuthorizationContext'

export interface OpenBrowserUrlInput {
  browser?: BrowserSelector
  owner: BrowserPageOwner
  conversationId: string
  until?: BrowserWaitSpec
  url: string
}

export interface OpenBrowserLocalInput {
  owner: BrowserPageOwner
  conversationId: string
  entryPath: string
  grants: readonly DirectoryGrant[]
  until?: BrowserWaitSpec
}

export class BrowserHostClient {
  readonly #peer: Pick<RuntimeRpcPeerContract, 'request'> & Partial<Pick<RuntimeRpcPeerContract, 'onRequest'>>

  constructor(peer: Pick<RuntimeRpcPeerContract, 'request'> & Partial<Pick<RuntimeRpcPeerContract, 'onRequest'>>) {
    this.#peer = peer
  }

  async workspace(input: BrowserWorkspaceParams, signal?: AbortSignal, authorize?: NetworkAuthorizer) {
    const params = browserWorkspaceParamsSchema.parse(input)
    const claim = params.action === 'claim' && params.target.browser ? beginNetworkRequest(this.#peer, signal) : undefined
    const networkId = params.action === 'begin' && authorize && signal
      ? registerTurnNetworkAuthorization(this.#peer, authorize, signal)
      : claim?.requestId
    try {
      const result = await this.#peer.request('host.browser.workspace', params, null, claim?.signal ?? signal, networkId)
      claim?.check()
      return browserTabsResultSchema.parse(result)
    }
    finally { claim?.dispose() }
  }

  async cancel(conversationId: string, owner: BrowserPageOwner): Promise<BrowserCloseResult> {
    const request = browserCancelParamsSchema.parse({ conversationId, owner })
    return browserCloseResultSchema.parse(await this.#peer.request('host.browser.cancel', request))
  }

  async createAdapterLease(
    input: BrowserAdapterIssueLeaseParams,
  ): Promise<BrowserAdapterLease> {
    const request = browserAdapterIssueLeaseParamsSchema.parse(input)
    return browserAdapterLeaseSchema.parse(await this.#peer.request(
      'host.browser.createAdapterLease',
      request,
    ))
  }

  async openUrl(input: OpenBrowserUrlInput): Promise<BrowserOpenResult> {
    const request = browserOpenParamsSchema.parse({
      conversationId: input.conversationId,
      owner: input.owner,
      ...(input.browser && { browser: input.browser }),
      target: { kind: 'url', url: input.url },
      ...(input.until ? { until: input.until } : {}),
    })
    return browserOpenResultSchema.parse(await requestWithNetworkAuthorization(this.#peer, 'host.browser.open', request))
  }

  async openLocal(input: OpenBrowserLocalInput): Promise<BrowserOpenResult> {
    const grants = [...input.grants]
    const resolution = await resolveGrantedPath(grants, input.entryPath, 'existing')
    const grant = grants.find(candidate => (
      candidate.grantId === resolution.grantId
      && candidate.root === resolution.root
    ))
    if (!grant)
      throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
    const request = browserOpenParamsSchema.parse({
      conversationId: input.conversationId,
      owner: input.owner,
      target: {
        entryPath: resolution.canonicalPath,
        kind: 'local-file',
        rootPath: grant.canonicalRoot,
      },
      ...(input.until ? { until: input.until } : {}),
    })
    return browserOpenResultSchema.parse(await requestWithNetworkAuthorization(this.#peer, 'host.browser.open', request))
  }

  async observe(input: BrowserObserveParams): Promise<BrowserObserveResult> {
    const request = browserObserveParamsSchema.parse(input)
    return browserObserveResultSchema.parse(await requestWithNetworkAuthorization(this.#peer, 'host.browser.observe', request))
  }

  async read(input: BrowserReadParams): Promise<BrowserReadResult> {
    const request = browserReadParamsSchema.parse(input)
    return browserReadResultSchema.parse(await requestWithNetworkAuthorization(this.#peer, 'host.browser.read', request))
  }

  async readScreenshot(input: BrowserScreenshotReadParams): Promise<BrowserScreenshotReadResult> {
    const request = browserScreenshotReadParamsSchema.parse(input)
    return browserScreenshotReadResultSchema.parse(await this.#peer.request('host.browser.readScreenshot', request))
  }

  async act(input: BrowserActParams): Promise<BrowserActResult> {
    const request = browserActParamsSchema.parse(input)
    return browserActResultSchema.parse(await requestWithNetworkAuthorization(this.#peer, 'host.browser.act', request))
  }

  async validateAction(
    input: BrowserValidateActionParams,
  ): Promise<BrowserValidateActionResult> {
    const request = browserValidateActionParamsSchema.parse(input)
    return browserValidateActionResultSchema.parse(await this.#peer.request(
      'host.browser.validateAction',
      request,
    ))
  }

  async acquireControl(
    input: BrowserAcquireControlParams,
  ): Promise<BrowserAcquireControlResult> {
    const request = browserAcquireControlParamsSchema.parse(input)
    return browserAcquireControlResultSchema.parse(await this.#peer.request(
      'host.browser.acquireControl',
      request,
    ))
  }

  async releaseControl(
    input: BrowserReleaseControlParams,
  ): Promise<BrowserReleaseControlResult> {
    const request = browserReleaseControlParamsSchema.parse(input)
    return browserReleaseControlResultSchema.parse(await this.#peer.request(
      'host.browser.releaseControl',
      request,
    ))
  }

  async getState(sessionId: string, owner?: BrowserPageOwner): Promise<BrowserStateResult> {
    const request = browserSessionParamsSchema.parse({ sessionId, owner })
    return browserStateResultSchema.parse(await this.#peer.request(
      'host.browser.getState',
      request,
    ))
  }

  async findSession(conversationId: string, owner: BrowserPageOwner): Promise<BrowserStateResult> {
    const request = browserFindSessionParamsSchema.parse({ conversationId, owner })
    return browserStateResultSchema.parse(await this.#peer.request(
      'host.browser.findSession',
      request,
    ))
  }

  async close(sessionId: string, owner?: BrowserPageOwner): Promise<BrowserCloseResult> {
    const request = browserSessionParamsSchema.parse({ sessionId, owner })
    return browserCloseResultSchema.parse(await this.#peer.request(
      'host.browser.close',
      request,
    ))
  }
}
