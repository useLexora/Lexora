import type { InjectionKey } from 'vue'
import type { ContentDragDestination } from '@/platform/desktop/contentWindowDrop'
import type { ResourceRef } from '@/workbench/common/workbench'
import { inject } from 'vue'

export type TaskWindowSource = { viewId: string } | { resource: ResourceRef }
export interface TaskWindowActions {
  move: (source: TaskWindowSource, target: string | null, destination: ContentDragDestination) => Promise<boolean>
  locate: (resource: ResourceRef) => { source: TaskWindowSource, windowId: string | null }
}
export const taskWindowActionsKey: InjectionKey<TaskWindowActions> = Symbol('task-window-actions')
export const useTaskWindowActions = () => inject(taskWindowActionsKey, null)
