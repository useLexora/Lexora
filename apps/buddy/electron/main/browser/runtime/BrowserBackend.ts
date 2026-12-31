import type {
  BrowserAction,
  BrowserActionReceipt,
  BrowserActParams,
  BrowserObservation,
  BrowserObserveParams,
  BrowserReadContent,
  BrowserReadParams,
  BrowserScreenshotReadParams,
  BrowserValidateActionParams,
  BrowserWaitOutcome,
  BrowserWaitSpec,
} from '../../../../shared/browser'
import type { BrowserActionOutcome } from '../../../../shared/browser/results'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'

export interface BrowserBackendInstance {
  readonly instanceId: string
  readonly generation: number
}

/** Native IDs and the unredacted URL stay in Main. Never resolve a target by title or URL. */
export interface BrowserBackendTarget extends BrowserBackendInstance {
  readonly tabId: string
  readonly documentId: string
  readonly url: string
  readonly title: string
  readonly visible: boolean
  readonly capabilities?: BrowserBackendCapabilities
}

export interface BrowserBackendContext {
  readonly sessionId: string
  readonly pageId: string
  readonly signal: AbortSignal
  readonly authorize: NetworkAuthorizer
  /** Recheck after every asynchronous boundary and immediately before input. */
  assertCurrent: () => void
  /** Call synchronously at the actual dispatch boundary, not at validation time. */
  onDispatch: () => void
  /** Report loss of the target/transport or actual human takeover. Never reacquire on failure. */
  revoke: (reason: 'disconnected' | 'closed' | 'user_controlled' | 'revoked') => void
}

export interface BrowserBackendLease {
  assertCurrent: () => void
  release: () => void | Promise<void>
}

export interface BrowserBackendCapabilities {
  readonly actions: readonly BrowserAction['kind'][]
  readonly read?: readonly NonNullable<BrowserReadParams['mode']>[]
  readonly screenshot?: boolean
  readonly fullPage?: boolean
  /** A disposable, isolated process cannot deliver a user page or retain a form draft. */
  readonly ephemeral?: boolean
  /** All requests caused by input/navigation, including redirects, are mediated or denied. */
  readonly network?: boolean
}

export interface BrowserBackendActionResult {
  receipt: BrowserActionReceipt
  outcome?: BrowserActionOutcome
  observation?: BrowserObservation
}

export interface BrowserBackendPage {
  readonly capabilities: BrowserBackendCapabilities
  state: () => BrowserBackendTarget
  acquire: (context: BrowserBackendContext) => BrowserBackendLease | Promise<BrowserBackendLease>
  observe: (input: BrowserObserveParams, context: BrowserBackendContext) => Promise<BrowserObservation>
  read?: (input: BrowserReadParams, context: BrowserBackendContext) => Promise<BrowserReadContent>
  readScreenshot?: (input: BrowserScreenshotReadParams, context: BrowserBackendContext) => { bytes: Uint8Array, mimeType: 'image/png' }
  validateAction?: (input: BrowserValidateActionParams, context: BrowserBackendContext) => void | Promise<void>
  act?: (input: BrowserActParams, context: BrowserBackendContext) => Promise<BrowserBackendActionResult>
  navigate?: (url: string, context: BrowserBackendContext, until?: BrowserWaitSpec) => Promise<BrowserWaitOutcome | undefined>
  show?: (context: BrowserBackendContext) => Promise<void>
  /** Only provided for pages created by this backend for this runtime. */
  close?: () => Promise<void>
  invalidate: () => void
  /** Release only the attachment, never close the original user page or browser. */
  detach: () => void | Promise<void>
}

export interface BrowserBackend {
  readonly source: string
  /** Explicit, approved discovery only. Factories must not probe, launch or connect. */
  list: (signal: AbortSignal, instance?: Partial<BrowserBackendInstance>) => Promise<readonly BrowserBackendTarget[]>
  /** Check an already selected document without prompting, enumerating or reconnecting. */
  isCurrent?: (target: BrowserBackendTarget) => boolean
  discard?: (target: BrowserBackendTarget) => void | Promise<void>
  attach: (target: BrowserBackendTarget, context: BrowserBackendContext) => Promise<BrowserBackendPage>
  /** Obtain explicit native consent before creating a new instance. Call onLaunch immediately before starting it. */
  create?: (instance: BrowserBackendInstance | undefined, context: BrowserBackendContext & { onLaunch?: () => void }) => Promise<BrowserBackendPage>
  dispose: () => void | Promise<void>
}
