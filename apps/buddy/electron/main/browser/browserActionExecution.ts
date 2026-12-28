import type { BrowserActionReceipt, BrowserActParams, BrowserObservation, BrowserValidateActionParams } from '../../../shared/browser'
import type { BrowserPageSession } from './BrowserPageSession'
import type { SemanticBrowserDriver } from './SemanticBrowserDriver'
import { BrowserHostError } from './BrowserHostError'
import { SemanticBrowserDriverError } from './SemanticBrowserDriver'

export function assertBrowserTargets(session: BrowserPageSession, driver: SemanticBrowserDriver, input: BrowserValidateActionParams) {
  const { action } = input
  if (action.kind === 'dialog') {
    if (!session.dialogs || input.observationId !== action.dialogId || input.documentRevision !== session.documentVersion)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Dialog observation expired')
    session.dialogs.validate(action)
    return
  }
  if (session.dialogs?.pending)
    throw new BrowserHostError('BROWSER_DIALOG_PENDING', 'A dialog is blocking this page')
  if (action.kind !== 'batch') {
    driver.validateAction(input)
    return
  }
  const seen = new Set<number>()
  for (const step of action.actions) {
    const target = driver.validateAction({ ...input, action: step })
    if (!target || seen.has(target.backendDOMNodeId))
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Invalid batch target', 'INVALID_TARGET')
    seen.add(target.backendDOMNodeId)
  }
}

export function dialogObservation(session: BrowserPageSession): BrowserObservation {
  const dialog = session.dialogs?.pending
  if (!dialog)
    throw new BrowserHostError('BROWSER_TARGET_STALE', 'Dialog has closed')
  const { pageId, sessionId, url, status } = session.state
  const source = URL.parse(url)
  if (!source || !['http:', 'https:'].includes(source.protocol))
    throw new BrowserHostError('BROWSER_TARGET_STALE', 'Dialog source is unavailable')
  return {
    pageId,
    sessionId,
    title: '',
    url: `${source.origin}/`,
    status: status === 'idle' ? 'ready' : status,
    documentRevision: session.documentVersion,
    observationId: dialog.dialogId,
    mode: 'semantic',
    elements: [],
    truncated: false,
    dialog,
  }
}

export async function executeBrowserBatch(
  session: BrowserPageSession,
  driver: SemanticBrowserDriver,
  input: BrowserActParams,
  assertControl: () => void,
  onDispatch: () => void,
  receipt: BrowserActionReceipt,
): Promise<BrowserActionReceipt> {
  if (input.action.kind !== 'batch')
    throw new BrowserHostError('BROWSER_TARGET_STALE', 'Missing form batch')
  const { actions } = input.action
  const { documentVersion, locationRevision, navigationSequence } = session
  const changed = () => session.documentVersion !== documentVersion || session.locationRevision !== locationRevision
    || session.navigationSequence !== navigationSequence
  const steps: NonNullable<BrowserActionReceipt['steps']> = []
  receipt.steps = steps
  receipt.skipped = actions.length
  for (const action of actions) {
    assertControl()
    if (changed() || session.dialogs?.pending || session.interactions.outcome) {
      receipt.effect = 'unknown'
      receipt.evidence = [session.dialogs?.pending ? 'dialog' : 'page-changed']
      break
    }
    let started = false
    try {
      const result = await driver.executeAction({ ...input, action }, () => {
        assertControl()
        if (changed())
          throw new BrowserHostError('BROWSER_TARGET_STALE', 'Document changed during batch', 'DOCUMENT_CHANGED')
      }, () => {
        onDispatch()
        started = true
      })
      steps.push({ effect: result.effect, evidence: result.evidence })
      receipt.skipped = actions.length - steps.length
      if (result.effect !== 'confirmed') {
        receipt.effect = steps.length === 1 ? result.effect : 'unknown'
        break
      }
      receipt.effect = receipt.skipped ? 'unknown' : 'confirmed'
    }
    catch (error) {
      steps.push({
        effect: started ? 'unknown' : 'not-dispatched',
        code: error instanceof BrowserHostError || error instanceof SemanticBrowserDriverError ? error.code : 'BROWSER_PAGE_FAILED',
      })
      receipt.effect = steps.length === 1 && !started ? 'not-dispatched' : 'unknown'
      receipt.skipped = actions.length - steps.length
      throw error
    }
  }
  return receipt
}

export function settleBrowserReceipt(receipt: BrowserActionReceipt, session: BrowserPageSession, navigated: boolean) {
  const evidence = new Set(receipt.evidence)
  const outcome = session.interactions.outcome
  if (outcome?.kind === 'opened-tab')
    evidence.add('new-tab')
  if (outcome?.kind === 'blocked')
    evidence.add('blocked')
  if (session.dialogs?.pending)
    evidence.add('dialog')
  if (navigated)
    evidence.add('navigation')
  if (evidence.size)
    receipt.evidence = [...evidence]
}
