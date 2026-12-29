import type { Ref } from 'vue'
import type { DocumentReadingPosition } from './DesktopDocumentContent.vue'
import type { FileDocumentMode } from './fileDocumentPresentation'
import { useResizeObserver } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'
import { extractMarkdownHeadings } from '@/shared/ui/markdown/markdownOutline'
import { alignOutlineHeadingTops, normalizeHeadingText, resolveActiveHeadingIndex, resolvePreviewScrollTopForLine, resolvePreviewSourceLine } from './documentReadingPosition'
import { isMarkdownFile } from './fileDocumentPresentation'

interface ReadingProps {
  name: string
  text?: string | null
  position?: DocumentReadingPosition
  mode: FileDocumentMode | null
  activeLine?: number | null
}

export function useMarkdownReading(
  root: Readonly<Ref<HTMLElement | null>>,
  props: ReadingProps,
  save: (position: DocumentReadingPosition) => void,
  showSource: (line: number) => void,
) {
  const outline = computed(() => props.text && isMarkdownFile(props.name) ? extractMarkdownHeadings(props.text) : [])
  const lineCount = computed(() => (props.text ?? '').split('\n').length)
  const sourceLine = shallowRef<number | null>(null)
  const activeLine = computed(() => props.activeLine ?? sourceLine.value)
  const previewHeading = shallowRef<number | null>(null)
  const activeHeading = computed(() => props.mode === 'preview' ? previewHeading.value : headingAt(activeLine.value))
  let target: { line?: number, top: number, left: number } | undefined
  let applied: { top: number, left: number } | undefined
  let tops: number[] | null = null
  let frame: number | undefined

  function headingAt(line: number | null) {
    if (line == null)
      return null
    return outline.value.findLast(heading => heading.line <= line)?.index ?? null
  }

  function measure(element: HTMLElement) {
    if (!outline.value.length)
      return []
    const origin = element.getBoundingClientRect().top - element.scrollTop
    const headings = Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6'), heading => ({
      text: normalizeHeadingText(heading.textContent ?? ''),
      top: heading.getBoundingClientRect().top - origin,
    })).filter(heading => heading.text)
    return alignOutlineHeadingTops(outline.value, headings)
  }

  function layout(element: HTMLElement) {
    return {
      outline: outline.value,
      headingTops: tops ?? [],
      textLineCount: lineCount.value,
      maxTop: Math.max(0, element.scrollHeight - element.clientHeight),
    }
  }

  function remember(element: HTMLElement) {
    if (element.scrollTop !== props.position?.scrollTop || element.scrollLeft !== props.position?.scrollLeft)
      save({ scrollTop: element.scrollTop, scrollLeft: element.scrollLeft })
  }

  function updateHeading(element: HTMLElement) {
    previewHeading.value = target?.line != null
      ? headingAt(target.line)
      : tops?.length ? resolveActiveHeadingIndex(element.scrollTop, tops) : null
  }

  function apply(element: HTMLElement) {
    if (target) {
      const { line, top, left } = target
      const state = layout(element)
      const offset = line == null ? top : resolvePreviewScrollTopForLine({ ...state, line })
      const x = line == null ? left : 0
      element.scrollTop = Math.min(offset ?? top, state.maxTop)
      element.scrollLeft = Math.min(x, Math.max(0, element.scrollWidth - element.clientWidth))
      applied = { top: element.scrollTop, left: element.scrollLeft }
      if (offset != null && applied.top + 1 >= offset && applied.left + 1 >= x && (line != null || top || left))
        remember(element)
    }
    updateHeading(element)
  }

  function scheduleLayout() {
    if (frame != null)
      return
    frame = requestAnimationFrame(() => {
      frame = undefined
      const element = root.value
      if (!element)
        return
      tops = measure(element)
      apply(element)
    })
  }

  function cancelRestore() {
    target = undefined
    applied = undefined
  }

  function onPreviewScroll() {
    const element = root.value
    if (!element || (applied && element.scrollTop === applied.top && element.scrollLeft === applied.left))
      return
    cancelRestore()
    remember(element)
    updateHeading(element)
  }

  function revealLine(line: number) {
    if (!root.value || props.mode !== 'preview' || !outline.value.length)
      return false
    target = { line, top: root.value.scrollTop, left: 0 }
    apply(root.value)
    return true
  }

  function savedTarget(line?: number | null) {
    return { line: line ?? undefined, top: props.position?.scrollTop ?? 0, left: props.position?.scrollLeft ?? 0 }
  }

  watch(() => props.name, () => {
    sourceLine.value = null
    previewHeading.value = null
    tops = null
    cancelRestore()
    if (props.mode === 'preview') {
      target = savedTarget()
      scheduleLayout()
    }
  })

  watch(() => props.mode, (mode, previous) => {
    if (mode === 'preview') {
      target = savedTarget(activeLine.value)
      return
    }
    const element = root.value
    if (previous !== 'preview' || !element)
      return
    tops ??= measure(element)
    const line = target?.line ?? resolvePreviewSourceLine({ ...layout(element), scrollTop: element.scrollTop })
    if (target?.line != null && applied)
      remember(element)
    cancelRestore()
    if (line != null && props.text) {
      sourceLine.value = line
      showSource(line)
    }
  })

  useResizeObserver([root, () => root.value?.firstElementChild as HTMLElement | null], scheduleLayout)
  watch(root, (element, _, cleanup) => {
    if (!element)
      return
    target ??= savedTarget()
    const mutation = new MutationObserver(scheduleLayout)
    mutation.observe(element, { childList: true, subtree: true, characterData: true })
    element.addEventListener('load', scheduleLayout, true)
    scheduleLayout()
    cleanup(() => {
      mutation.disconnect()
      element.removeEventListener('load', scheduleLayout, true)
      if (frame != null)
        cancelAnimationFrame(frame)
      frame = undefined
      tops = null
      applied = undefined
    })
  }, { flush: 'post' })

  return { activeHeading, sourceLine, revealLine, onPreviewScroll, cancelRestore }
}
