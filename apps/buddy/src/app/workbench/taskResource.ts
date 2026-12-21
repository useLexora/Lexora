import type { ReadonlyJsonObject } from '@buddy-shared/workbench/workbenchState'
import type { ResourceRef } from '@/workbench/common/workbench'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'

export interface TaskResource extends ResourceRef {
  readonly scheme: 'task'
  readonly data: ResourceRef['data'] & { readonly branchId?: string }
}

export interface DraftResource extends ResourceRef {
  readonly scheme: 'draft'
  readonly data: ResourceRef['data'] & { readonly spaceId: string | null }
}

export type TaskWorkspaceResource = TaskResource | DraftResource

export function taskResource(id: string, branchId?: string | null): TaskResource {
  return { scheme: 'task', id, data: typeof branchId === 'string' ? { branchId } : {} }
}

export function draftResource(id: string, spaceId: string | null = null): DraftResource {
  return { scheme: 'draft', id, data: { spaceId } }
}

export function parseTaskResource(resource: ResourceRef): TaskWorkspaceResource | null {
  if (resource.scheme === 'task') {
    const { branchId, ...data } = resource.data
    const target = taskResource(resource.id, typeof branchId === 'string' ? branchId : undefined)
    return { ...target, data: { ...data, ...target.data } }
  }
  if (resource.scheme === 'draft')
    return { ...draftResource(resource.id), data: { ...resource.data, spaceId: typeof resource.data.spaceId === 'string' ? resource.data.spaceId : null } }
  return null
}

export function resolveTaskResource(controller: WorkbenchController, resource: TaskWorkspaceResource): TaskWorkspaceResource {
  if (resource.scheme !== 'task' || resource.data.branchId !== undefined)
    return resource
  const focused = controller.context.view
  const selectedViewId = focused?.location === 'main' ? focused.id : controller.pane(controller.layout.activePane)?.view
  const selected = selectedViewId ? controller.layout.views[selectedViewId]?.resource : null
  const selectedResource = selected && parseTaskResource(selected)
  if (selectedResource?.scheme === 'task' && selectedResource.id === resource.id)
    return selectedResource
  const opened = Object.values(controller.layout.views).map(view => parseTaskResource(view.resource)).filter(target => target?.scheme === 'task' && target.id === resource.id)
  const branches = controller.layout.auxiliary.taskBranches
  const rememberedBranch = branches && typeof branches === 'object' && !Array.isArray(branches) ? (branches as ReadonlyJsonObject)[resource.id] : undefined
  const previous = opened.find(target => target?.data.branchId === rememberedBranch) ?? opened[0]
  return previous ?? (typeof rememberedBranch === 'string' ? taskResource(resource.id, rememberedBranch) : resource)
}

export function isLegacyDraftResource(resource: TaskWorkspaceResource): boolean {
  return resource.scheme === 'draft' && (resource.id === 'global' || resource.id === resource.data.spaceId)
}
