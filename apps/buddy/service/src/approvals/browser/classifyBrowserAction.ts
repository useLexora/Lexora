import type { BrowserAction, BrowserObservedElement } from '../../../../shared/browser'

export type BrowserActionClassification
  = { access: 'read' | 'interaction' }
    | { blocked: true, reason: 'BROWSER_HUMAN_INPUT_REQUIRED' | 'BROWSER_TARGET_REQUIRED' }

export interface ClassifyBrowserActionInput {
  action: BrowserAction
  observationContainsHumanInput: boolean
  target: BrowserObservedElement | null
}

export function classifyBrowserAction(
  input: ClassifyBrowserActionInput,
): BrowserActionClassification {
  const { action, target } = input
  if (action.kind === 'press' && !action.ref && input.observationContainsHumanInput)
    return { blocked: true, reason: 'BROWSER_TARGET_REQUIRED' }
  if (target?.inputMode && action.kind !== 'scroll' && action.kind !== 'wait'
    && !(action.kind === 'fillPassword' && target.inputMode === 'password')
    && !(action.kind === 'authenticate' && ['password', 'otp'].includes(target.inputMode))) {
    return { blocked: true, reason: 'BROWSER_HUMAN_INPUT_REQUIRED' }
  }

  switch (action.kind) {
    case 'scroll':
    case 'stop':
    case 'wait':
      return { access: 'read' }
    case 'back':
    case 'forward':
    case 'reload':
    case 'navigate':
    case 'fill':
    case 'fillPassword':
    case 'authenticate':
    case 'batch':
    case 'dialog':
    case 'download':
    case 'drag':
    case 'setChecked':
    case 'upload':
    case 'select':
    case 'type':
    case 'click':
    case 'clickAt':
    case 'dblclick':
    case 'hover':
    case 'press':
      return { access: 'interaction' }
  }
}
