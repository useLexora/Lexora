import type { ClosePreparation } from '@buddy-shared/lifecycle/closePreparation'
import type { ExtensionViews } from '@/modules/extensions'
import type { WorkbenchView } from '@/workbench/common/workbench'

export function createContextMovePreparation(
  views: () => readonly WorkbenchView[],
  extensions: Pick<ExtensionViews, 'surfaces' | 'prepareClosePlan'>,
  warnUnsaved: () => void,
  confirmReload: (tabId: string, signal: AbortSignal) => Promise<boolean>,
) {
  return async (tabIds: readonly string[], signal: AbortSignal): Promise<ClosePreparation | false> => {
    const tabs = new Set(tabIds)
    function targets() {
      const all = views()
      const owners = new Set(all.filter(view => tabs.has(view.id) || (typeof view.state.contextTabId === 'string' && tabs.has(view.state.contextTabId))).map(view => view.id))
      return all.filter(view => view.resource.scheme === 'extension' && (owners.has(view.id) || (typeof view.state.inlineOwner === 'string' && owners.has(view.state.inlineOwner)))).map(view => view.id)
    }
    const ids = new Set(targets())
    const plans: ClosePreparation[] = []
    for (const id of ids) {
      const plan = await extensions.prepareClosePlan(id, signal)
      if (!plan || signal.aborted)
        return false
      // A plugin may report a dirty document without registering a close handler.
      if (extensions.surfaces.get(id)?.documentInfo?.dirty) {
        warnUnsaved()
        return false
      }
      plans.push(plan)
    }
    // Some editors keep all edits in memory and never publish documentInfo.
    const unknown = [...ids].some((id) => {
      const surface = extensions.surfaces.get(id)
      return surface?.ready && !surface.documentInfo
    })
    if (unknown && !await confirmReload(tabIds[0]!, signal))
      return false
    return { validate: () => {
      const current = targets()
      return !signal.aborted && current.length === ids.size && current.every(id => ids.has(id)) && plans.every(plan => plan.validate())
    } }
  }
}
