import type { BrowserCapability, BrowserDescriptor, BrowserErrorCode, BrowserSelector, BrowserTabSummary } from '../../../shared/browser'
import type { BrowserUseInput } from './browserToolContract'

export type BrowserOriginalTab = Extract<BrowserTabSummary, { reason: 'user_tab' }>
export type BrowserBoundTab = Extract<BrowserTabSummary, { canControl: true }>

export function targetError(code: BrowserErrorCode): never {
  throw Object.assign(new Error(code), { code })
}

export function isExternalBrowser(browser?: BrowserSelector) {
  return !!browser && browser.source !== 'builtin'
}

export function matchesBrowser(actual: BrowserDescriptor | undefined, requested?: BrowserSelector) {
  const identity = actual ?? { source: 'builtin', instanceId: 'builtin', generation: 0 }
  return !requested || (identity.source === requested.source
    && (requested.instanceId === undefined || requested.instanceId === identity.instanceId)
    && (requested.generation === undefined || requested.generation === identity.generation))
}

function allowedCapability(browser: BrowserDescriptor, capability: BrowserCapability) {
  if (!isExternalBrowser(browser))
    return true
  if (!browser.ephemeral)
    return ['observe', 'read', 'screenshot', 'wait', 'show', 'release'].includes(capability)
  // Detaching this headless process would discard it, not return a page to its user.
  return !['show', 'release', 'open', 'upload', 'download', 'fillPassword', 'authenticate'].includes(capability)
}

export function browserForTool(browser: BrowserDescriptor) {
  return { ...browser, capabilities: browser.capabilities.filter(capability => allowedCapability(browser, capability)) }
}

export function requireCapability(browser: BrowserDescriptor | undefined, capability: BrowserCapability) {
  if (browser && (!browser.capabilities.includes(capability) || !allowedCapability(browser, capability)))
    targetError('BROWSER_CAPABILITY_UNAVAILABLE')
}

export function requireBoundTab(tab: BrowserTabSummary | undefined): BrowserBoundTab {
  if (!tab)
    targetError('BROWSER_TAB_GONE')
  if (tab.canControl)
    return tab
  if (tab.reason === 'busy')
    targetError('BROWSER_IN_USE')
  if (tab.reason === 'user_controlled')
    targetError('BROWSER_USER_CONTROLLED')
  targetError('BROWSER_CONTROL_REQUIRED')
}

export function selectBrowserTarget(tabs: BrowserTabSummary[], input: BrowserUseInput): BrowserOriginalTab | BrowserBoundTab {
  const { tabId } = input
  const { intent, browser, match } = input.action === 'use' ? input : { intent: 'original' }
  const needle = match?.trim().toLowerCase()
  const matches = tabs.filter((tab) => {
    if ((tabId && tab.tabId !== tabId) || !matchesBrowser(tab.browser, browser))
      return false
    // An ID is a constraint, not authority. Never replace a requested original with an agent copy.
    if (!tab.canControl && !('target' in tab))
      return !!tabId
    if (intent === 'original' && (tab.browser?.ephemeral || (tab.canControl && !tab.userTab)))
      return false
    if (!tab.canControl && (intent === 'resume' || (intent === 'auto' && !tabId)))
      return false
    return !needle || tab.title.toLowerCase().includes(needle) || tab.url.toLowerCase().includes(needle)
  })
  if (matches.length > 1)
    targetError('BROWSER_TARGET_AMBIGUOUS')
  const tab = matches[0]
  if (!tab)
    targetError('BROWSER_TARGET_NOT_FOUND')
  if ('target' in tab) {
    if (!matchesBrowser(tab.target.browser, tab.browser) || !matchesBrowser(tab.browser, tab.target.browser))
      targetError('BROWSER_TARGET_STALE')
    return tab
  }
  return requireBoundTab(tab)
}
