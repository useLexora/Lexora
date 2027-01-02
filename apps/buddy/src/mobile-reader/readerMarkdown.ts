import type { ReaderSend } from './readerProtocol'
import { setCustomComponents } from 'markstream-vue'
import { computed, inject, provide } from 'vue'
import { safeMarkdownHtmlComponents } from '../shared/ui/markdown/safeMarkdownRenderers'
import ReaderInlineImage from './ReaderInlineImage.vue'
import { readerImageHostKey, readerImageOutputsKey } from './readerInlineImages'

export const readerMarkdownId = 'lexora-reader-chat'
setCustomComponents(readerMarkdownId, { ...safeMarkdownHtmlComponents, image: ReaderInlineImage })

export function provideReaderMarkdown(getRunId: () => string | null, send: ReaderSend) {
  // The file strip belongs to the last reply, but earlier paragraphs can reference the same outputs.
  const outputs = inject(readerImageOutputsKey, undefined)
  const runId = computed(getRunId)
  const output = computed(() => runId.value ? outputs?.value[runId.value] : undefined)
  provide(readerImageHostKey, { runId, output, send })
}
