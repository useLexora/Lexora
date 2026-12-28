import type { DocumentReadingPosition } from '@/shared/ui/files/DesktopDocumentContent.vue'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { shallowReactive, shallowRef, watch } from 'vue'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { resourceKey } from '@/workbench/common/workbench'

export function useFileReadingPosition(view: () => WorkbenchView) {
  const { controller } = useWorkbench()
  const readingPosition = shallowRef<DocumentReadingPosition>({})
  let timer: ReturnType<typeof setTimeout> | undefined
  let flush: () => void

  watch([() => view().id, () => resourceKey(view().resource)], ([id, key], _, cleanup) => {
    const { previewScrollTop, previewScrollLeft } = view().state
    const position = shallowReactive<DocumentReadingPosition>({
      scrollTop: typeof previewScrollTop === 'number' ? previewScrollTop : undefined,
      scrollLeft: typeof previewScrollLeft === 'number' ? previewScrollLeft : undefined,
    })
    readingPosition.value = position
    flush = () => {
      if (timer === undefined)
        return
      clearTimeout(timer)
      timer = undefined
      const current = controller.layout.views[id] ?? controller.navigation.find(id)?.view
      if (!current || resourceKey(current.resource) !== key)
        return
      controller.updateView(id, {
        state: { ...current.state, previewScrollTop: position.scrollTop ?? 0, previewScrollLeft: position.scrollLeft ?? 0 },
      })
    }
    cleanup(flush)
  }, { immediate: true })

  function saveReadingPosition(change: Partial<DocumentReadingPosition>) {
    Object.assign(readingPosition.value, change)
    if (change.scrollTop === undefined && change.scrollLeft === undefined)
      return
    clearTimeout(timer)
    timer = setTimeout(flush, 120)
  }

  return { readingPosition, saveReadingPosition }
}
