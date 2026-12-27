<script setup lang="ts">
import type { createReadingEditor } from './markdownReading'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'

const props = defineProps<{ text: string, name: string, language: string, resolveImage?: MarkdownImageResolver }>()
const emit = defineEmits<{ edit: [text: string], ready: [], openLink: [href: string] }>()
const root = useTemplateRef<HTMLElement>('root')
const failed = ref(false)
const ready = ref(false)
defineExpose({ ready })
let editor: ReturnType<typeof createReadingEditor> | undefined
let disposed = false

// The stock uploader inserts temporary blob URLs. Only persistent paths belong in a file.
const imageHint = ref(false)
function checkFiles(event: ClipboardEvent | DragEvent) {
  const files = 'clipboardData' in event ? event.clipboardData?.files : event.dataTransfer?.files
  if (!files?.length)
    return
  event.preventDefault()
  event.stopPropagation()
  imageHint.value = true
}

// Crepe uses the same element for row/column menus and reordering.
function preventTableReorder(event: DragEvent) {
  if (event.target instanceof Element && event.target.closest('.milkdown-table-block .cell-handle')) {
    event.preventDefault()
    event.stopPropagation()
  }
}

function openLink(event: MouseEvent) {
  const link = (event.target as Element).closest('a[href]')
  if (!link)
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.ctrlKey || event.metaKey || !link.closest('[contenteditable="true"]'))
    emit('openLink', link.getAttribute('href')!)
}

function showOriginal() {
  failed.value = true
  void editor?.crepe.destroy()
  editor = undefined
}
function syncText(text: string) {
  if (editor?.setText(text) === false)
    showOriginal()
}

onMounted(async () => {
  try {
    const { createReadingEditor } = await import('./markdownReading')
    if (!root.value || disposed)
      return
    const instance = createReadingEditor(root.value, {
      text: props.text,
      name: props.name,
      language: props.language,
      resolveImage: src => props.resolveImage?.(src) ?? { kind: 'default' },
      edit: text => emit('edit', text),
    })
    editor = instance
    await instance.crepe.create()
    if (disposed) {
      await instance.crepe.destroy()
      return
    }
    syncText(props.text)
  }
  catch {
    showOriginal()
  }
  ready.value = true
  emit('ready')
})
watch(() => props.text, (text) => {
  if (ready.value)
    syncText(text)
})
watch(() => props.language, language => editor?.setLanguage(language))
onBeforeUnmount(() => {
  disposed = true
  if (ready.value)
    void editor?.crepe.destroy()
})
</script>

<template>
  <slot v-if="failed" />
  <template v-else>
    <p v-if="imageHint" role="status" class="text-muted text-sm">
      {{ language === 'zh-CN' ? '请先保存图片，再输入相对路径或 HTTPS 链接。' : 'Save the image first and insert its relative path or HTTPS URL.' }}
    </p>
    <div ref="root" class="markdown-reading" @click.capture="openLink" @paste.capture="checkFiles" @dragstart.capture="preventTableReorder" @drop.capture="checkFiles" @input="imageHint = false" />
  </template>
</template>
