import type { ClosePreparation } from '@buddy-shared/lifecycle/closePreparation'
import type { ExtensionViews } from '@/modules/extensions'
import type { WorkbenchLayout } from '@/workbench/common/workbench'
import { contextViewTab } from '@/workbench/common/contextViewTab'

export function createContextMovePreparation(
  views: () => WorkbenchLayout['views'],
  extensions: Pick<ExtensionViews, 'surfaces' | 'prepareClosePlan'>,
  warn: (tabId: string, signal: AbortSignal, reason: 'busy' | 'dirty') => Promise<void>,
  confirmReload: (tabId: string, signal: AbortSignal) => Promise<boolean>,
) {
  return async (tabIds: readonly string[], signal: AbortSignal, preview = false): Promise<ClosePreparation | false> => {
    const tabs = new Set(tabIds)
    function targets() {
      const all = views()
      const result = new Map<string, string>()
      for (const view of Object.values(all)) {
        if (view.resource.scheme !== 'extension')
          continue
        const tabId = contextViewTab(view, all)
        if (tabs.has(tabId))
          result.set(view.id, tabId)
      }
      return result
    }
    const owners = targets()
    if (signal.aborted || (preview && owners.size))
      return false
    const plans: ClosePreparation[] = []
    const guards = new Map<string, () => boolean>()
    let unknown: string | undefined
    for (const [id, tab] of owners) {
      const surface = extensions.surfaces.get(id)
      const session = surface?.session
      const ready = surface?.ready
      const busy = surface?.opening || (session && !ready) || surface?.pendingWrites?.size
      if (busy || surface?.documentInfo?.dirty) {
        await warn(tab, signal, busy ? 'busy' : 'dirty')
        return false
      }
      const needsConsent = ready && !surface?.documentInfo
      if (needsConsent)
        unknown ??= tab
      guards.set(id, () => extensions.surfaces.get(id) === surface && surface?.session === session && surface?.ready === ready
        && !surface?.opening && !surface?.pendingWrites?.size && !surface?.documentInfo?.dirty && (!ready || !!surface?.documentInfo || !!needsConsent))
    }
    const validate = () => {
      const current = targets()
      return !signal.aborted && current.size === owners.size && [...current].every(([id, tab]) => owners.get(id) === tab)
        && [...guards.values()].every(check => check()) && plans.every(plan => plan.validate())
    }
    if (unknown && (!await confirmReload(unknown, signal) || !validate()))
      return false
    for (const [id, check] of guards) {
      if (signal.aborted || !check())
        return false
      const plan = await extensions.prepareClosePlan(id, signal)
      if (!plan)
        return false
      plans.push(plan)
    }
    return validate() ? { validate } : false
  }
}
