<script setup lang="ts">
import type { CodeBlockNodeProps } from 'markstream-vue'
import type { FileDocumentMode } from '@/shared/ui/files/fileDocumentPresentation'
import { ChevronDown16Regular, ChevronRight16Regular } from '@vicons/fluent'
import { useTimeoutFn } from '@vueuse/core'
import { isDiffCodeBlock, resolveCodeBlockHeader, resolvePreCodeLayoutStyle, resolvePreCodeVisualOptions } from 'markstream-core'
import MarkdownRender, { getLanguageIcon, languageMap, PreCodeNode, resolveLanguageId } from 'markstream-vue'
import { NButton, NTooltip, useMessage } from 'naive-ui'
import { computed, inject, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopDocumentModes from '@/shared/ui/files/DesktopDocumentModes.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { markdownHtmlContextKey } from './safeMarkdownHtml'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  node: CodeBlockNodeProps['node']
  loading?: boolean
  codeBlockOptions?: CodeBlockNodeProps['codeBlockOptions']
  clipboardWriter: (text: string) => Promise<void>
  indexKey: string
}>()

const htmlContext = inject(markdownHtmlContextKey)
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const message = useMessage()
const expanded = shallowRef(true)
const modes = ['preview', 'source'] as const
const mode = shallowRef<FileDocumentMode | null>('source')
const bodyId = useId()
const languageId = computed(() => resolveLanguageId(props.node.language))
const isMarkdown = computed(() => languageId.value === 'markdown')
const languageIcon = computed(() => `data:image/svg+xml,${encodeURIComponent(getLanguageIcon(languageId.value))}`)
const diff = computed(() => isDiffCodeBlock(props.node))
const header = computed(() => {
  const id = languageId.value
  const label = languageMap[id] ?? (id === 'plaintext' ? 'Plain Text' : id.charAt(0).toUpperCase() + id.slice(1))
  return resolveCodeBlockHeader(props.node.raw, label, diff.value)
})
const visual = computed(() => resolvePreCodeVisualOptions(props.codeBlockOptions))
const sourceStyle = computed(() => resolvePreCodeLayoutStyle(visual.value, { showLineNumbers: true, diff: diff.value }))
const copied = shallowRef(false)
const resetCopy = useTimeoutFn(() => copied.value = false, 1400, { immediate: false })
async function copySource() {
  try {
    await props.clipboardWriter(props.node.code)
    copied.value = true
    resetCopy.start()
  }
  catch {
    message.error(t('desktop.chat.copyFailed'))
  }
}
</script>

<template>
  <div class="buddy-markdown-code-block code-block-container min-w-0 overflow-hidden rounded-control border border-solid border-[var(--code-border)]">
    <header class="code-block-header flex min-w-0 items-center gap-1 bg-[var(--code-header-bg)] px-2 py-1 text-muted">
      <button type="button" class="flex min-w-0 items-center gap-1.5 truncate rounded-micro px-1 py-0.5 text-left text-inherit hover:bg-hover focus-visible:outline-focus" :aria-expanded="expanded" :aria-controls="bodyId" @click="expanded = !expanded">
        <DesktopIcon :component="expanded ? ChevronDown16Regular : ChevronRight16Regular" :size="14" aria-hidden="true" />
        <img :src="languageIcon" alt="" class="h-4 w-4 shrink-0">
        <span class="min-w-0 font-mono text-xs"><span class="block truncate">{{ header.title }}</span><small v-if="header.caption" class="block truncate">{{ header.caption }}</small></span>
      </button>
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <DesktopDocumentModes v-if="isMarkdown && expanded" v-model="mode" :modes="modes" :language="language" data-reader-layout-intent />
        <NTooltip trigger="hover" :delay="350">
          <template #trigger>
            <NButton class="buddy-icon-button" size="tiny" quaternary :aria-label="t(copied ? 'desktop.chat.copied' : 'desktop.chat.copy')" @click="copySource">
              <template #icon>
                <DesktopIcon :name="copied ? 'messageCopied' : 'messageCopy'" />
              </template>
            </NButton>
          </template>
          {{ t(copied ? 'desktop.chat.copied' : 'desktop.chat.copy') }}
        </NTooltip>
      </div>
    </header>
    <div :id="bodyId" :hidden="!expanded">
      <template v-if="expanded">
        <MarkdownRender
          v-if="isMarkdown && mode === 'preview' && htmlContext"
          v-bind="htmlContext.nestedRendererProps.value"
          class="bg-reading px-3 py-2"
          :content="node.code"
          :index-key="`${indexKey}-preview`"
        />
        <PreCodeNode v-else :node="node" :loading="loading" :show-line-numbers="true" class="code-pre-fallback" :class="{ 'is-wrap': visual.overflow === 'wrap' }" :style="sourceStyle" />
      </template>
    </div>
  </div>
</template>
