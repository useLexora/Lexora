<script setup lang="ts">
import type { BuddyTextQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { FileDocumentMode } from './fileDocumentPresentation'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import type { MediaReadingPosition } from '@/shared/ui/media/DesktopMediaPreview.vue'
import type { PrepareResourceQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { imagePreviewItem } from '@buddy-shared/files/imagePreview'
import { computed, nextTick, onBeforeUnmount, shallowRef, useSlots, useTemplateRef, watch } from 'vue'
import DesktopMarkdownContent from '@/shared/ui/markdown/DesktopMarkdownContent.vue'
import { extractMarkdownHeadings } from '@/shared/ui/markdown/markdownOutline'
import BuddyImagePreview from '@/shared/ui/media/BuddyImagePreview.vue'
import DesktopImagePreviewTrigger from '@/shared/ui/media/DesktopImagePreviewTrigger.vue'
import DesktopMediaPreview from '@/shared/ui/media/DesktopMediaPreview.vue'
import { useDocumentImagePreview } from '@/shared/ui/media/useDocumentImagePreview'
import { readResourceTextSelection } from '@/shared/ui/selection/resourceQuoteSelection'
import { useQuoteHighlight } from '@/shared/ui/selection/useQuoteHighlight'
import DesktopMonacoFile from './DesktopMonacoFile.vue'
import { alignOutlineHeadingTops, normalizeHeadingText, resolveActiveHeadingIndex, resolvePreviewScrollTopForLine, resolvePreviewSourceLine } from './documentReadingPosition'
import { isMarkdownFile } from './fileDocumentPresentation'

export interface DocumentReadingPosition {
  scrollTop?: number
  scrollLeft?: number
  source?: editor.ICodeEditorViewState | null
  media?: MediaReadingPosition
}

const props = withDefaults(defineProps<{ position?: DocumentReadingPosition, activeLine?: number | null, mode: FileDocumentMode | null, name: string, text?: string | null, imageUrl?: string | null, mediaKind?: 'audio' | 'video' | null, mediaUrl?: string | null, resolveImage?: MarkdownImageResolver, visible?: boolean, language: BuddyLocale, writeClipboardText: (text: string) => Promise<void>, wrap?: boolean, sourceReady?: boolean, revealSource?: (quote: BuddyTextQuote) => boolean, quoteSource?: BuddyTextQuote['source'], prepareQuote?: PrepareResourceQuote }>(), { wrap: true, visible: true })
const emit = defineEmits<{ previewError: [], position: [change: Partial<DocumentReadingPosition>], openLink: [href: string], jumpToLine: [line: number], activeHeading: [index: number | null] }>()
defineSlots<{ source?: () => unknown, preview?: () => unknown }>()
const slots = useSlots()
const { preview, prepareImage, openImage } = useDocumentImagePreview(() => props.language)
watch([() => props.imageUrl, () => props.mode, () => props.visible, () => props.name], () => {
  preview.value = null
})
const markdown = useTemplateRef<HTMLElement>('markdown')
const monaco = useTemplateRef<InstanceType<typeof DesktopMonacoFile>>('monaco')
const previewActiveHeadingIndex = shallowRef<number | null>(null)
const sourceLine = shallowRef<number | null>(null)
const outline = computed(() => props.text && isMarkdownFile(props.name)
  ? extractMarkdownHeadings(props.text)
  : [])
const activeHeadingIndex = computed(() => {
  if (props.mode === 'preview')
    return previewActiveHeadingIndex.value
  const line = props.activeLine ?? sourceLine.value
  if (line == null)
    return null
  let index: number | null = null
  for (const heading of outline.value) {
    if (heading.line <= line)
      index = heading.index
    else
      break
  }
  return index
})
watch(activeHeadingIndex, index => emit('activeHeading', index), { immediate: true })

const PREVIEW_SETTLE_MS = 320
const PREVIEW_RESTORE_TIMEOUT_MS = 5000

let savedPreviewTop = props.position?.scrollTop ?? 0
let savedPreviewLeft = props.position?.scrollLeft ?? 0
let restoringPreviewScroll = false
let stopPreviewRestore: (() => void) | undefined
const pendingSourceLine = shallowRef<number | null>(null)
const pendingPreviewLine = shallowRef<number | null>(null)
const lastKnownLine = shallowRef<number | null>(null)
const entryPreviewLine = shallowRef<number | null>(null)
const previewScrolled = shallowRef(false)
watch(() => [props.position?.scrollTop, props.position?.scrollLeft] as const, ([top, left]) => {
  savedPreviewTop = typeof top === 'number' ? top : 0
  savedPreviewLeft = typeof left === 'number' ? left : 0
}, { immediate: true })
watch(() => props.activeLine, (line) => {
  if (typeof line === 'number' && line > 0)
    lastKnownLine.value = line
})

function stopPreviewScrollRestore() {
  stopPreviewRestore?.()
  stopPreviewRestore = undefined
  restoringPreviewScroll = false
}

function readHeadingTops(root: HTMLElement): number[] | null {
  const rootTop = root.getBoundingClientRect().top
  const headings = [...root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')]
    .map(element => ({ text: normalizeHeadingText(element.textContent ?? ''), top: root.scrollTop + element.getBoundingClientRect().top - rootTop }))
    .filter(heading => heading.text.length > 0)
  return alignOutlineHeadingTops(outline.value, headings)
}

// Markdown bodies render in async batches; keep re-applying the saved scroll offset until layout reaches it.
function startPreviewScrollRestore(element: HTMLElement) {
  stopPreviewScrollRestore()
  let targetTop = Math.max(0, savedPreviewTop)
  let targetLeft = Math.max(0, savedPreviewLeft)
  if (!targetTop && !targetLeft && pendingPreviewLine.value == null) {
    element.scrollTop = 0
    element.scrollLeft = 0
    updateActiveHeading()
    return
  }
  restoringPreviewScroll = true
  let finished = false
  let frame = 0
  let mutation: MutationObserver | undefined
  let resize: ResizeObserver | undefined
  let reachedAt = 0
  let lastTargetTop = Number.NaN
  let lastMaxTop = Number.NaN
  let lastMaxLeft = Number.NaN
  const finish = () => {
    if (finished)
      return
    finished = true
    pendingPreviewLine.value = null
    stopPreviewScrollRestore()
    rememberScroll()
    updateActiveHeading()
  }
  const apply = () => {
    if (finished || !element.isConnected)
      return
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight)
    let lineReady = true
    const line = pendingPreviewLine.value
    if (line != null) {
      const resolved = resolvePreviewScrollTopForLine({
        line,
        outline: outline.value,
        headingTops: readHeadingTops(element) ?? [],
        maxTop,
        textLineCount: (props.text ?? '').split('\n').length,
      })
      if (resolved == null) {
        lineReady = false
        targetTop = Math.max(0, savedPreviewTop)
        targetLeft = Math.max(0, savedPreviewLeft)
      }
      else {
        targetTop = resolved
        targetLeft = 0
      }
    }
    const maxLeft = Math.max(0, element.scrollWidth - element.clientWidth)
    const nextTop = Math.min(targetTop, maxTop)
    const nextLeft = Math.min(targetLeft, maxLeft)
    if (Math.abs(element.scrollTop - nextTop) > 0.5)
      element.scrollTop = nextTop
    if (Math.abs(element.scrollLeft - nextLeft) > 0.5)
      element.scrollLeft = nextLeft
    updateActiveHeading()
    const scrolledIntoTarget = Math.abs(element.scrollTop - nextTop) <= 1 && Math.abs(element.scrollLeft - nextLeft) <= 1
    const layoutSettled = Math.abs(maxTop - lastMaxTop) <= 0.5
      && Math.abs(maxLeft - lastMaxLeft) <= 0.5
      && Math.abs(targetTop - lastTargetTop) <= 0.5
    lastMaxTop = maxTop
    lastMaxLeft = maxLeft
    lastTargetTop = targetTop
    if (lineReady && scrolledIntoTarget && layoutSettled) {
      if (!reachedAt)
        reachedAt = Date.now()
      else if (Date.now() - reachedAt >= PREVIEW_SETTLE_MS)
        finish()
    }
    else {
      reachedAt = 0
    }
  }
  let scheduled = false
  const schedule = () => {
    if (scheduled || finished)
      return
    scheduled = true
    frame = requestAnimationFrame(() => {
      scheduled = false
      apply()
      if (!finished)
        schedule()
    })
  }
  const cancelByUser = () => finish()
  element.addEventListener('wheel', cancelByUser, { passive: true })
  element.addEventListener('pointerdown', cancelByUser)
  element.addEventListener('touchstart', cancelByUser, { passive: true })
  element.addEventListener('keydown', cancelByUser)
  element.addEventListener('load', schedule, true)
  if (typeof MutationObserver !== 'undefined') {
    mutation = new MutationObserver(schedule)
    mutation.observe(element, { childList: true, subtree: true, characterData: true })
  }
  if (typeof ResizeObserver !== 'undefined') {
    resize = new ResizeObserver(schedule)
    resize.observe(element)
    for (const child of element.children)
      resize.observe(child)
  }
  const timeout = setTimeout(finish, PREVIEW_RESTORE_TIMEOUT_MS)
  stopPreviewRestore = () => {
    finished = true
    mutation?.disconnect()
    resize?.disconnect()
    cancelAnimationFrame(frame)
    clearTimeout(timeout)
    element.removeEventListener('wheel', cancelByUser)
    element.removeEventListener('pointerdown', cancelByUser)
    element.removeEventListener('touchstart', cancelByUser)
    element.removeEventListener('keydown', cancelByUser)
    element.removeEventListener('load', schedule, true)
  }
  schedule()
}

watch(markdown, (element) => {
  stopPreviewScrollRestore()
  if (element)
    startPreviewScrollRestore(element)
}, { flush: 'post' })

function onSourceLine(line: number) {
  sourceLine.value = line
  if (line > 0)
    lastKnownLine.value = line
}

function previewSourceLine(): number | null {
  if (!props.text)
    return null
  if (!previewScrolled.value && entryPreviewLine.value != null)
    return entryPreviewLine.value
  const root = markdown.value
  if (!root)
    return null
  const resolved = resolvePreviewSourceLine({
    scrollTop: root.scrollTop,
    maxTop: Math.max(0, root.scrollHeight - root.clientHeight),
    textLineCount: props.text.split('\n').length,
    outline: outline.value,
    headingTops: readHeadingTops(root) ?? [],
  })
  return resolved ?? lastKnownLine.value ?? outline.value[0]?.line ?? null
}

function revealPendingSourceLine() {
  const line = pendingSourceLine.value
  if (line == null || props.mode === 'preview')
    return
  if (slots.source) {
    pendingSourceLine.value = null
    emit('jumpToLine', line)
    return
  }
  if (monaco.value?.revealLine?.(line))
    pendingSourceLine.value = null
}

watch(() => monaco.value?.ready, (ready) => {
  if (ready)
    revealPendingSourceLine()
})

watch(() => props.mode, (next, previous) => {
  if (previous === 'preview' && next !== 'preview') {
    const line = previewSourceLine()
    pendingPreviewLine.value = null
    stopPreviewScrollRestore()
    rememberScroll()
    if (line == null) {
      pendingSourceLine.value = null
      return
    }
    lastKnownLine.value = line
    pendingSourceLine.value = line
    void nextTick(revealPendingSourceLine)
  }
  if (next === 'preview') {
    pendingSourceLine.value = null
    if (previous !== 'preview') {
      const line = props.activeLine ?? sourceLine.value ?? lastKnownLine.value
      entryPreviewLine.value = line
      pendingPreviewLine.value = line
      previewScrolled.value = false
    }
    void nextTick(updateActiveHeading)
  }
})

watch(outline, () => {
  void nextTick(() => {
    if (props.mode === 'preview')
      updateActiveHeading()
  })
})

watch(() => props.name, () => {
  lastKnownLine.value = null
  entryPreviewLine.value = null
  previewScrolled.value = false
  pendingSourceLine.value = null
  pendingPreviewLine.value = null
  stopPreviewScrollRestore()
})

watch(() => [props.text, props.name] as const, () => {
  if (props.mode !== 'preview')
    return
  const element = markdown.value
  if (!element)
    return
  void nextTick(() => {
    if (props.mode === 'preview' && markdown.value === element)
      startPreviewScrollRestore(element)
  })
})

onBeforeUnmount(stopPreviewScrollRestore)

function rememberScroll() {
  const element = markdown.value
  if (!element)
    return
  savedPreviewTop = element.scrollTop
  savedPreviewLeft = element.scrollLeft
  emit('position', { scrollTop: element.scrollTop, scrollLeft: element.scrollLeft })
}

function updateActiveHeading() {
  const root = markdown.value
  if (!root || props.mode !== 'preview' || !outline.value.length) {
    previewActiveHeadingIndex.value = null
    return
  }
  const tops = readHeadingTops(root)
  previewActiveHeadingIndex.value = tops?.length ? resolveActiveHeadingIndex(root.scrollTop, tops) : null
}

function onPreviewScroll() {
  if (restoringPreviewScroll) {
    updateActiveHeading()
    return
  }
  previewScrolled.value = true
  rememberScroll()
  updateActiveHeading()
}

const highlight = useQuoteHighlight('buddy-resource-quote')
const ready = computed(() => props.mode === 'preview' ? !!markdown.value : props.sourceReady ?? monaco.value?.ready ?? false)
function reveal(quote: BuddyTextQuote) {
  if (props.mode === 'preview')
    return !!markdown.value && highlight.show(markdown.value, quote, markdown.value)
  return props.revealSource?.(quote) ?? monaco.value?.reveal(quote) ?? false
}
defineExpose({ ready, reveal, revealLine })
function revealLine(line: number) {
  const element = markdown.value
  if (props.mode !== 'preview' || !element || !outline.value.length)
    return false
  pendingPreviewLine.value = line
  startPreviewScrollRestore(element)
  return true
}
function quoteText(event: MouseEvent) {
  const root = markdown.value
  if (!props.quoteSource || !props.prepareQuote || !root)
    return
  const selection = root.ownerDocument.getSelection()
  const quote = readResourceTextSelection(root, selection, props.quoteSource)
  if (!quote || !selection?.containsNode(event.target as Node, true))
    return
  const show = props.prepareQuote(quote, event.clientX, event.clientY, 'menu')
  if (show) {
    event.preventDefault()
    show()
  }
}
</script>

<template>
  <div class="desktop-document-content relative flex flex-1 flex-col min-w-0 min-h-0 overflow-hidden bg-surface">
    <BuddyImagePreview v-if="preview" show click-to-inspect :language="language" :items="[preview]" @update:show="show => { if (!show) preview = null }" />
    <slot v-if="mode === 'preview' && $slots.preview" name="preview" />
    <DesktopMediaPreview v-else-if="mode === 'preview' && mediaKind && mediaUrl" :position="position?.media" :kind="mediaKind" :src="mediaUrl" :name="name" :language="language" :visible="visible" @position="media => emit('position', { media })" />
    <div v-else-if="mode === 'preview' && text != null" class="desktop-document-content__preview relative flex flex-1 min-h-0 min-w-0">
      <article ref="markdown" class="desktop-document-content__markdown flex-1 min-h-0 overflow-auto pt-[20px] pr-[24px] pb-[32px] pl-[24px] text-fg font-sans [overflow-wrap:anywhere]" @scroll.passive="onPreviewScroll" @contextmenu="quoteText" @load.capture="prepareImage" @click="openImage" @keydown="openImage">
        <DesktopMarkdownContent :content="text" :resolve-image="resolveImage" remote-images="allow" code-overflow="scroll" :language="language" :write-clipboard-text="writeClipboardText" @open-link="emit('openLink', $event)" />
      </article>
    </div>
    <div v-else-if="mode === 'preview' && imageUrl" class="desktop-document-content__image grid flex-1 min-h-0 overflow-auto p-[16px] place-items-center">
      <DesktopImagePreviewTrigger
        class="w-full h-full min-h-0" :src="imageUrl" :name="name" :language="language"
        @click="preview = imagePreviewItem(imageUrl, { name }) ?? null" @error="$emit('previewError')"
      />
    </div>
    <div v-else-if="(mode === 'source' || mode === 'edit') && text != null" class="desktop-document-content__source relative flex flex-1 min-h-0 min-w-0">
      <slot name="source">
        <DesktopMonacoFile ref="monaco" :view-state="position?.source" :language="language" :text="text" :path="name" :wrap="wrap" :quote-source="quoteSource" :prepare-quote="prepareQuote" @view-state="source => emit('position', { source })" @line="onSourceLine" />
      </slot>
    </div>
    <div v-else class="desktop-document-content__empty grid flex-1 min-h-0 p-[24px] [overflow-wrap:anywhere] text-muted text-[13px]">
      {{ name }}
    </div>
  </div>
</template>

<style scoped lang="scss">
.desktop-document-content__markdown :deep(::highlight(buddy-resource-quote)) { background: var(--buddy-accent-solid); color: var(--buddy-text-on-accent); }
.desktop-document-content__markdown { --buddy-chat-final-font-size: 0.875rem; --buddy-chat-final-line-height: 1.75; }
.desktop-document-content__empty { place-content: center; }
</style>
