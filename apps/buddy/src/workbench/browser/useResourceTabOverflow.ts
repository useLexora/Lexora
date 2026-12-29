import type { Ref } from 'vue'
import { ref, watch } from 'vue'

export function useResourceTabOverflow(
  root: Readonly<Ref<HTMLElement | null>>,
  trigger: Readonly<Ref<HTMLElement | null>>,
  count: () => number,
) {
  const overflow = ref(false)
  const fadeLeft = ref(false)
  const fadeRight = ref(false)

  function update() {
    const el = root.value
    if (!el) {
      overflow.value = false
      fadeLeft.value = false
      fadeRight.value = false
      return
    }
    // The overflow trigger takes layout width; add it back when deciding whether overflow is still needed.
    const extra = overflow.value ? (trigger.value?.offsetWidth ?? 0) : 0
    overflow.value = el.scrollWidth > el.clientWidth + extra
    fadeLeft.value = overflow.value && el.scrollLeft > 0
    fadeRight.value = overflow.value && el.scrollLeft + el.clientWidth < el.scrollWidth - 1
  }

  watch([root, trigger], ([el], _, onCleanup) => {
    if (!el) {
      update()
      return
    }
    const view = el.ownerDocument.defaultView
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    observer?.observe(el)
    el.addEventListener('scroll', update, { passive: true })
    view?.addEventListener('resize', update)
    onCleanup(() => {
      observer?.disconnect()
      el.removeEventListener('scroll', update)
      view?.removeEventListener('resize', update)
    })
    update()
  }, { immediate: true, flush: 'post' })

  watch(count, update, { flush: 'post' })

  return { overflow, fadeLeft, fadeRight }
}
