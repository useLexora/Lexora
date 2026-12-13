import type { BrowserErrorCode, BrowserRecoveryAction } from '../../../shared/browser'
import type { DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserTabSummary } from '../../../shared/browser/results'
import type { BrowserSessionState } from './BrowserPageSession'
import { browserStateSnapshotSchema } from '../../../shared/browser'
import { redactBrowserRuntimeUrl } from './browserPrivacy'

export function projectBrowserTab(state: BrowserSessionState, tabId: string, reason?: Extract<BrowserTabSummary, { canControl: false }>['reason']): BrowserTabSummary {
  const { visible, workState = 'idle', title, url, status } = state
  if (reason || workState === 'user_controlled')
    return { tabId, visible, workState, canControl: false, reason: reason ?? 'user_controlled' }
  return { tabId, visible, workState, canControl: true, title, status, url: redactBrowserRuntimeUrl(url) }
}

export function projectBrowserState(state: DesktopBrowserState) {
  return browserStateSnapshotSchema.parse({
    ...(state.owner ? { owner: state.owner } : {}),
    canGoBack: state.canGoBack,
    canGoForward: state.canGoForward,
    ...(state.workState ? { workState: state.workState } : {}),
    controller: state.controller,
    controlEpoch: state.controlEpoch,
    conversationId: state.conversationId,
    pageId: state.pageId,
    security: state.security,
    sessionId: state.sessionId,
    status: state.status,
    title: state.title,
    visible: state.visible,
    error: state.error
      ? {
          code: state.error.code,
          reason: state.error.reason ?? null,
          recovery: browserRecovery(
            state.error.code,
            'read_again',
          ),
        }
      : null,
    profileMode: state.profileMode,
    url: redactBrowserRuntimeUrl(state.url),
  })
}

export function browserRecovery(
  code: BrowserErrorCode,
  fallback: BrowserRecoveryAction | null,
): BrowserRecoveryAction | null {
  switch (code) {
    case 'BROWSER_TAB_REQUIRED':
    case 'BROWSER_TAB_GONE': return 'list_tabs'
    case 'BROWSER_CONTROL_REQUIRED':
    case 'BROWSER_DIALOG_PENDING':
    case 'BROWSER_HUMAN_INPUT_REQUIRED':
      return 'request_human_control'
    case 'BROWSER_PAGE_CRASHED':
    case 'BROWSER_SESSION_EVICTED':
    case 'BROWSER_SESSION_NOT_FOUND':
      return 'open_again'
    case 'BROWSER_IN_USE':
    case 'BROWSER_PAGE_UNRESPONSIVE':
    case 'BROWSER_TARGET_STALE':
      return 'read_again'
    case 'BROWSER_NAVIGATION_BLOCKED':
      return null
    case 'BROWSER_PAGE_FAILED':
      return fallback
    default:
      return null
  }
}
