import type { Ref } from 'vue'
import { shallowRef } from 'vue'

type MountProjection = (root: HTMLElement, title: string, view: HTMLElement | null, ownerDocument: Readonly<Ref<Document>>) => () => void

let mount: MountProjection | undefined

export function registerTaskDragProjection(renderer: MountProjection) {
  mount = renderer
  return () => {
    if (mount === renderer)
      mount = undefined
  }
}

export function mountTaskDragProjection(root: HTMLElement, handle: Element, title: string, previewElement?: () => HTMLElement | null, ownerDocument = shallowRef(root.ownerDocument)): () => void {
  const selector = '.workbench__view[data-view-id][data-resource-id]'
  const view = handle.closest<HTMLElement>(selector) ?? previewElement?.()?.closest<HTMLElement>(selector) ?? null
  const taskId = handle.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
  return mount?.(root, title, view?.isConnected && (!taskId || taskId === view.dataset.resourceId) ? view : null, ownerDocument) ?? (() => {})
}
