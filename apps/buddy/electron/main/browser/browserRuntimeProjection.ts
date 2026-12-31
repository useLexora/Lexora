import type { BrowserErrorCode, BrowserRecoveryAction } from '../../../shared/browser'
import type { DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserTabSummary } from '../../../shared/browser/results'
import type { BrowserPageSession, BrowserSessionState } from './BrowserPageSession'
import { browserStateSnapshotSchema } from '../../../shared/browser'
import { redactBrowserRuntimeUrl } from './browserPrivacy'

export function projectUserTab(session: BrowserPageSession): Extract<BrowserTabSummary, { reason: 'user_tab' }> {
  const { sessionId, pageId, controlEpoch, title, url, visible, status } = session.state
  return {
    tabId: session.tabId,
    visible,
    workState: 'idle',
    canControl: false,
    reason: 'user_tab',
    title,
    url: redactBrowserRuntimeUrl(url),
    status,
    target: { sessionId, pageId, documentVersion: session.documentVersion, locationRevision: session.locationRevision, controlEpoch },
  }
}

export function projectBrowserTab(state: BrowserSessionState, tabId: string, reason?: Exclude<Extract<BrowserTabSummary, { canControl: false }>['reason'], 'user_tab'>): BrowserTabSummary {
  const { visible, workState = 'idle', title, url, status } = state
  if (reason || workState === 'user_controlled')
    return { tabId, visible, workState, canControl: false, reason: reason ?? 'user_controlled' }
  return { tabId, visible, workState, canControl: true, ...(!state.owner && { userTab: true }), title, status, url: redactBrowserRuntimeUrl(url) }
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
    case 'BROWSER_TAB_GONE':
    case 'BROWSER_PASSWORD_UNAVAILABLE':
    case 'BROWSER_CONTROL_REQUIRED': return 'list_tabs'
    case 'BROWSER_USER_CONTROLLED': return 'wait_for_handback'
    case 'BROWSER_HUMAN_INPUT_REQUIRED': return 'request_human_input'
    case 'BROWSER_PAGE_CRASHED':
    case 'BROWSER_SESSION_EVICTED':
    case 'BROWSER_SESSION_NOT_FOUND':
      return 'open_again'
    case 'BROWSER_IN_USE':
    case 'BROWSER_DIALOG_PENDING':
    case 'BROWSER_PAGE_UNRESPONSIVE':
    case 'BROWSER_TARGET_REQUIRED':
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
