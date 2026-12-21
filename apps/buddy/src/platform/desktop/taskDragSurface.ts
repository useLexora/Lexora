import { TASK_DRAG_CARD } from '@buddy-electron/shared/contentWindowDragBadge'
import { shallowRef } from 'vue'
import { mountTaskDragProjection } from './taskDragProjection'

export function createTaskDragSurface(handle: Element, title: string, previewElement?: () => HTMLElement | null) {
  const root = handle.ownerDocument.createElement('div')
  const ownerDocument = shallowRef(root.ownerDocument)
  root.dataset.taskDragPreview = ''
  root.inert = true
  root.setAttribute('aria-hidden', 'true')
  root.style.width = `${TASK_DRAG_CARD.width}px`
  root.style.height = `${TASK_DRAG_CARD.height}px`
  let unmount: (() => void) | undefined
  return {
    root,
    mount(parent: HTMLElement) {
      if (parent !== root.parentElement) {
        const scrollport = root.querySelector<HTMLElement>('[data-chat-scroll-viewport]')
        const top = scrollport?.scrollTop
        parent.append(root)
        ownerDocument.value = root.ownerDocument
        if (scrollport && top !== undefined)
          scrollport.scrollTop = top
      }
      unmount ??= mountTaskDragProjection(root, handle, title, previewElement, ownerDocument)
    },
    dispose() {
      unmount?.()
      root.remove()
    },
  }
}

export function dimTaskDragSource(handle: Element, previewElement?: () => HTMLElement | null) {
  const view = handle.closest('.workbench__view') ?? previewElement?.()?.closest('.workbench__view')
  const row = handle.closest('[data-task-id]')
  const elements = [view, row].filter((el): el is Element => el != null)
  for (const el of elements)
    el.setAttribute('data-task-drag-source', '')
  return () => {
    for (const el of elements)
      el.removeAttribute('data-task-drag-source')
  }
}
