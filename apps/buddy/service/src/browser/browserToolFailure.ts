import type { BrowserActionReceipt, BrowserError } from '../../../shared/browser'
import type { BrowserToolFailureCode, BrowserToolOperation } from './browserToolContract'
import { browserRecoveryHint } from './browserGuidance'
import { BROWSER_ACT_TOOL_NAME, BROWSER_OPEN_TOOL_NAME, BROWSER_READ_TOOL_NAME, BROWSER_SNAPSHOT_TOOL_NAME, BROWSER_TASK_TABS_TOOL_NAME, browserToolFailureCodes } from './browserToolContract'

export function browserToolOperation(toolName: string): BrowserToolOperation | null {
  if (toolName === BROWSER_TASK_TABS_TOOL_NAME)
    return 'tabs'
  if (toolName === BROWSER_ACT_TOOL_NAME)
    return 'act'
  if (toolName === BROWSER_READ_TOOL_NAME)
    return 'read'
  if (toolName === BROWSER_SNAPSHOT_TOOL_NAME)
    return 'snapshot'
  return toolName === BROWSER_OPEN_TOOL_NAME ? 'open' : null
}

export function browserFailureResult(
  operation: BrowserToolOperation,
  code: BrowserToolFailureCode,
  recovery: BrowserError['recovery'],
  reason: BrowserError['reason'] = null,
  receipt: BrowserActionReceipt | undefined = operation === 'act' ? { effect: 'not-dispatched' } : undefined,
) {
  if (code === 'BROWSER_TAB_REQUIRED' || code === 'BROWSER_TAB_GONE'
    || (code === 'BROWSER_CONTROL_REQUIRED' && (!recovery || operation === 'tabs'))
    || (code === 'BROWSER_TARGET_STALE' && operation === 'tabs')) {
    recovery = 'list_tabs'
  }
  if (code === 'BROWSER_USER_CONTROLLED')
    recovery = 'wait_for_handback'
  if (code === 'BROWSER_HUMAN_INPUT_REQUIRED')
    recovery = 'request_human_input'
  if (code === 'BROWSER_TARGET_REQUIRED' || code === 'BROWSER_DIALOG_PENDING' || (code === 'BROWSER_TARGET_STALE' && operation === 'act'))
    recovery = 'read_again'
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ code, reason, recovery, receipt, hint: browserRecoveryHint(code, reason, operation) }) }],
    details: { code, operation, reason, recovery },
    isError: true,
  }
}

export function browserPolicyBlock(toolName: string, reason: string) {
  const operation = browserToolOperation(toolName)
  if (operation && browserToolFailureCodes.has(reason))
    return browserFailureResult(operation, reason as BrowserToolFailureCode, null).content[0]!.text
}
