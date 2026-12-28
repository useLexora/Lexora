<script setup lang="ts">
import type { BuddyTextQuote } from '@buddy-shared/conversation/buddyUserContent'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { PrepareResourceQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { loadDesktopMonaco, observeDesktopMonacoTheme } from '@/shared/ui/monaco/desktopMonaco'
import { monacoFileLanguage } from '@/shared/ui/monaco/monacoFileLanguage'
import { revealMonacoQuote } from '@/shared/ui/selection/revealMonacoQuote'
import { registerMonacoResourceQuote } from '@/shared/ui/selection/useMonacoResourceQuote'

const props = defineProps<{ text: string, path: string, wrap: boolean, viewState?: Monaco.editor.ICodeEditorViewState | null, language: 'zh-CN' | 'en-US', quoteSource?: BuddyTextQuote['source'], prepareQuote?: PrepareResourceQuote }>()
const emit = defineEmits<{ viewState: [state: Monaco.editor.ICodeEditorViewState | null], line: [line: number] }>()
const { t } = useBuddyI18n(() => props.language)
const activeEditor = shallowRef<Monaco.editor.IStandaloneCodeEditor>()
function revealLine(line: number) {
  const current = activeEditor.value
  if (!current)
    return false
  current.revealLineNearTop(line, 1 as Monaco.editor.ScrollType)
  current.setPosition({ lineNumber: line, column: 1 })
  emit('line', line)
  return true
}
defineExpose({
  ready: computed(() => !!activeEditor.value),
  reveal: (quote: BuddyTextQuote) => !!activeEditor.value && revealMonacoQuote(activeEditor.value, quote),
  revealLine,
})
const container = useTemplateRef<HTMLElement>('container')
const failed = shallowRef(false)
watch(container, async (element, _previous, onCleanup) => {
  let active = true
  let editor: Monaco.editor.IStandaloneCodeEditor | undefined
  let model: Monaco.editor.ITextModel | undefined
  let stopTheme: (() => void) | undefined
  let stopUpdates: (() => void) | undefined
  let stopCursor: { dispose: () => void } | undefined
  let stopScroll: { dispose: () => void } | undefined
  function dispose() {
    stopCursor?.dispose()
    stopScroll?.dispose()
    stopUpdates?.()
    stopTheme?.()
    if (activeEditor.value === editor)
      activeEditor.value = undefined
    editor?.dispose()
    model?.dispose()
  }
  onCleanup(() => {
    active = false
    if (editor)
      emit('viewState', editor.saveViewState())
    dispose()
  })
  if (!element)
    return
  failed.value = false
  try {
    const monaco = await loadDesktopMonaco()
    if (!active)
      return
    model = monaco.editor.createModel(props.text, 'plaintext')
    editor = monaco.editor.create(element, {
      model,
      automaticLayout: true,
      readOnly: true,
      domReadOnly: true,
      contextmenu: true,
      fontSize: 12,
      lineHeight: 20,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: false },
      renderLineHighlight: 'none',
      padding: { top: 8, bottom: 8 },
    })
    if (props.quoteSource && props.prepareQuote)
      registerMonacoResourceQuote(editor, { label: () => t('desktop.chat.quoteSelection'), source: () => props.quoteSource!, prepare: (...args) => props.prepareQuote?.(...args) ?? null })
    activeEditor.value = editor
    stopCursor = editor.onDidChangeCursorPosition(event => emit('line', event.position.lineNumber))
    const createdEditor = editor
    stopScroll = editor.onDidScrollChange(() => {
      const visible = createdEditor.getVisibleRanges()[0]?.startLineNumber
      if (typeof visible === 'number')
        emit('line', visible)
    })
    stopTheme = observeDesktopMonacoTheme(monaco, editor)
    stopUpdates = watch(() => [props.text, props.path, props.wrap] as const, ([text, path, wrap], previous) => {
      if (!editor || !model)
        return
      if (model.getValue() !== text)
        model.setValue(text)
      monaco.editor.setModelLanguage(model, monacoFileLanguage(path))
      editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' })
      if (path !== previous?.[1])
        editor.setScrollTop(0)
    }, { immediate: true })
    if (props.viewState)
      editor.restoreViewState(props.viewState)
    emit('line', editor.getPosition()?.lineNumber ?? 1)
  }
  catch {
    dispose()
    if (active)
      failed.value = true
  }
}, { immediate: true })
</script>

<template>
  <div class="desktop-monaco-file relative w-full h-full min-w-0 min-h-0">
    <div ref="container" class="w-full h-full" />
    <div v-if="failed" class="absolute inset-0 grid place-items-center text-muted bg-surface">
      <slot name="error" />
    </div>
  </div>
</template>
