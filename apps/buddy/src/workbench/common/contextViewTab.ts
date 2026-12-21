import type { WorkbenchLayout, WorkbenchView } from './workbench'

export function contextViewTab(view: WorkbenchView, views: WorkbenchLayout['views']): string {
  const owner = typeof view.state.inlineOwner === 'string' ? views[view.state.inlineOwner] : view
  return typeof owner?.state.contextTabId === 'string' ? owner.state.contextTabId : owner?.id ?? view.id
}
