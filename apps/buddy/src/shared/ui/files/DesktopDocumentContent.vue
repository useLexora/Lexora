<script setup lang="ts">
import type { BuddyTextQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { editor } from 'monaco-editor/editor/editor.api.js'
import type { FileDocumentMode } from './fileDocumentPresentation'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import type { MediaReadingPosition } from '@/shared/ui/media/DesktopMediaPreview.vue'
import type { PrepareResourceQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { imagePreviewItem } from '@buddy-shared/files/imagePreview'
import { computed, useTemplateRef, watch } from 'vue'
import DesktopMarkdownContent from '@/shared/ui/markdown/DesktopMarkdownContent.vue'
import BuddyImagePreview from '@/shared/ui/media/BuddyImagePreview.vue'
import DesktopImagePreviewTrigger from '@/shared/ui/media/DesktopImagePreviewTrigger.vue'
import DesktopMediaPreview from '@/shared/ui/media/DesktopMediaPreview.vue'
import { useDocumentImagePreview } from '@/shared/ui/media/useDocumentImagePreview'
import { readResourceTextSelection } from '@/shared/ui/selection/resourceQuoteSelection'
import { useQuoteHighlight } from '@/shared/ui/selection/useQuoteHighlight'
import DesktopMonacoFile from './DesktopMonacoFile.vue'
import MarkdownReading from './MarkdownReading.vue'

export interface DocumentReadingPosition {
  scrollTop?: number
  scrollLeft?: number
  source?: editor.ICodeEditorViewState | null
  media?: MediaReadingPosition
}

const props = withDefaults(defineProps<{ editableMarkdown?: boolean, position?: DocumentReadingPosition, mode: FileDocumentMode | null, name: string, text?: string | null, imageUrl?: string | null, mediaKind?: 'audio' | 'video' | null, mediaUrl?: string | null, resolveImage?: MarkdownImageResolver, visible?: boolean, language: BuddyLocale, writeClipboardText: (text: string) => Promise<void>, wrap?: boolean, sourceReady?: boolean, revealSource?: (quote: BuddyTextQuote) => boolean, quoteSource?: BuddyTextQuote['source'], prepareQuote?: PrepareResourceQuote }>(), { wrap: true, visible: true })
const emit = defineEmits<{ markdownEdit: [text: string], previewError: [], position: [change: Partial<DocumentReadingPosition>], openLink: [href: string] }>()
defineSlots<{ source?: () => unknown, preview?: () => unknown }>()
const { preview, prepareImage, openImage } = useDocumentImagePreview(() => props.language)
watch([() => props.imageUrl, () => props.mode, () => props.visible, () => props.name], () => {
  preview.value = null
})
const markdown = useTemplateRef<HTMLElement>('markdown')
const reading = useTemplateRef<InstanceType<typeof MarkdownReading>>('reading')
function restoreScroll() {
  if (markdown.value && props.position) {
    markdown.value.scrollLeft = props.position.scrollLeft ?? 0
    markdown.value.scrollTop = props.position.scrollTop ?? 0
  }
}
watch(markdown, restoreScroll, { flush: 'post' })
function rememberScroll() {
  if (!props.position || !markdown.value)
    return
  emit('position', { scrollTop: markdown.value.scrollTop, scrollLeft: markdown.value.scrollLeft })
}
const monaco = useTemplateRef<InstanceType<typeof DesktopMonacoFile>>('monaco')
const highlight = useQuoteHighlight('buddy-resource-quote')
const ready = computed(() => props.mode === 'preview' ? !!markdown.value && (!props.editableMarkdown || !!reading.value?.ready) : props.sourceReady ?? monaco.value?.ready ?? false)
function reveal(quote: BuddyTextQuote) {
  if (props.mode === 'preview')
    return !!markdown.value && highlight.show(markdown.value, quote, markdown.value)
  return props.revealSource?.(quote) ?? monaco.value?.reveal(quote) ?? false
}
defineExpose({ ready, reveal })
function quoteText(event: MouseEvent) {
  const root = markdown.value
  if (!props.quoteSource || !props.prepareQuote || !root)
    return
  const selection = root.ownerDocument.getSelection()
  const quote = readResourceTextSelection(root, selection, props.quoteSource, reading.value?.readCode)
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
  <div class="desktop-document-content flex flex-1 flex-col min-w-0 min-h-0 overflow-hidden bg-surface">
    <BuddyImagePreview v-if="preview" show click-to-inspect :language="language" :items="[preview]" @update:show="show => { if (!show) preview = null }" />
    <slot v-if="mode === 'preview' && $slots.preview" name="preview" />
    <DesktopMediaPreview v-else-if="mode === 'preview' && mediaKind && mediaUrl" :position="position?.media" :kind="mediaKind" :src="mediaUrl" :name="name" :language="language" :visible="visible" @position="media => emit('position', { media })" />
    <article v-else-if="mode === 'preview' && text != null" ref="markdown" class="desktop-document-content__markdown flex-1 min-h-0 overflow-auto pt-[20px] pr-[24px] pb-[32px] pl-[24px] text-fg font-sans [overflow-wrap:anywhere]" @scroll.passive="rememberScroll" @contextmenu="quoteText" @load.capture="prepareImage" @click="openImage" @keydown="openImage">
      <MarkdownReading v-if="editableMarkdown" :key="name" ref="reading" :text="text" :name="name" :language="language" :resolve-image="resolveImage" @ready="restoreScroll" @edit="emit('markdownEdit', $event)" @open-link="emit('openLink', $event)">
        <DesktopMarkdownContent :content="text" :resolve-image="resolveImage" remote-images="allow" code-overflow="scroll" :language="language" :write-clipboard-text="writeClipboardText" @open-link="emit('openLink', $event)" />
      </MarkdownReading>
      <DesktopMarkdownContent v-else :content="text" :resolve-image="resolveImage" remote-images="allow" code-overflow="scroll" :language="language" :write-clipboard-text="writeClipboardText" @open-link="emit('openLink', $event)" />
    </article>
    <div v-else-if="mode === 'preview' && imageUrl" class="desktop-document-content__image grid flex-1 min-h-0 overflow-auto p-[16px] place-items-center">
      <DesktopImagePreviewTrigger
        class="w-full h-full min-h-0" :src="imageUrl" :name="name" :language="language"
        @click="preview = imagePreviewItem(imageUrl, { name }) ?? null" @error="$emit('previewError')"
      />
    </div>
    <template v-else-if="(mode === 'source' || mode === 'edit') && text != null">
      <slot name="source">
        <DesktopMonacoFile ref="monaco" :view-state="position?.source" :language="language" :text="text" :path="name" :wrap="wrap" :quote-source="quoteSource" :prepare-quote="prepareQuote" @view-state="source => emit('position', { source })" />
      </slot>
    </template>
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
