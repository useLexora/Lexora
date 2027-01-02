import type { JsonObject } from '@earendil-works/pi-ai'
import type { WebErrorCode, WebSearchProvider, WebSearchWeakReason } from '../../../shared/network/webProtocol'

export type WebAttempt = JsonObject & {
  provider: string
  code: WebErrorCode | null
  durationMs: number
  rateLimitScope?: 'github-api'
  quality?: 'weak'
  reason?: WebSearchWeakReason
}
export interface WebFailure { ok: false, code: WebErrorCode, provider: string | null, attempts: WebAttempt[] }
export const LOCAL_ADMISSION_ERRORS = new Set<WebErrorCode>(['WEB_BUSY', 'WEB_QUEUE_TIMEOUT', 'WEB_CANCELLED', 'WEB_PROVIDER_UNAVAILABLE'])

export interface WebOperationFact {
  readonly phase: 'started' | 'attempt-started' | 'attempt-finished' | 'render-fallback' | 'received' | 'cache-published' | 'cache-cleanup-failed' | 'settled'
  readonly provider?: WebSearchProvider | 'official' | 'local'
  readonly mode?: 'http' | 'render' | 'remote'
  readonly attempt?: number
  readonly count?: number
  readonly durationMs?: number
  readonly errorCode?: WebErrorCode
  readonly outcome?: 'completed' | 'failed'
  readonly cancelled?: boolean
}

export type WebCapabilityChange = WebOperationFact & { readonly operationId: string, readonly revision: number, readonly kind: 'search' | 'fetch' }
export type WebOperationObserver = (fact: WebOperationFact) => void
