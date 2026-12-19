<script setup lang="ts">
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalArtifact, LocalArtifactText } from '@buddy-shared/artifacts/artifactApi'
import type { BuddyArtifactQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ArtifactViewMode } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { DocumentReadingPosition } from '@/shared/ui/files/DesktopDocumentContent.vue'
import { isTextArtifactMimeType } from '@buddy-shared/artifacts/artifactApi'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { NButton, NSpin } from 'naive-ui'
import { computed, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { fileOpeningHandler, taskFileImageResolver, useFileOpening } from '@/modules/files'
import { FileIcon, FolderIcon } from '@/shared/ui/file-icon'
import DesktopDocumentContent from '@/shared/ui/files/DesktopDocumentContent.vue'
import BuddyImagePreview from '@/shared/ui/media/BuddyImagePreview.vue'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { useResourceQuoteReveal } from '@/shared/ui/selection/useResourceQuoteReveal'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { useArtifactActions } from '../artifacts/artifactActionsContext'
import { artifactMediaKind } from './artifactContextPresentation'
import DesktopArtifactToolbar from './DesktopArtifactToolbar.vue'
import { useArtifactPreview } from './useArtifactPreview'

const props = defineProps<{
  artifact: LocalArtifact
  providerId?: string
  position?: DocumentReadingPosition
  tabId: string
  visible: boolean
  language: BuddyLocale
  readArtifactText: (artifactId: string) => Promise<LocalArtifactText>
  resolveTaskFile?: LocalChatApi['taskFiles']['resolve']
  writeClipboardText: (text: string) => Promise<void>
}>()
const emit = defineEmits<{ position: [id: string, version: string, change: Partial<DocumentReadingPosition>] }>()
function savePosition(change: Partial<DocumentReadingPosition>) {
  emit('position', props.tabId, props.artifact.updatedAt, change)
}
const viewMode = defineModel<ArtifactViewMode>('viewMode', { required: true })
const opening = useFileOpening()
const artifactActions = useArtifactActions()
const referenceImage = computed(() => artifactActions ? () => artifactActions.referenceArtifact(props.artifact) : undefined)
const provider = computed(() => {
  const selected = props.providerId
    ? opening?.snapshot.value.providers.find(provider => provider.id === props.providerId && provider.available)
    ?? resolveBuiltinFileOpening(props.artifact.name, 'standalone').candidates.find(provider => provider.id === props.providerId)
    : opening?.resolve(props.artifact.name, 'standalone').provider
  return selected?.builtin ? selected : resolveBuiltinFileOpening(props.artifact.name, 'standalone').provider
})
const handler = computed(() => fileOpeningHandler(provider.value))
const markdown = computed(() => handler.value?.preview === 'markdown')
const image = computed(() => handler.value?.preview === 'image')
const mediaKind = computed(() => handler.value?.preview === 'media' ? artifactMediaKind(props.artifact) : null)
const mediaUrl = computed(() => mediaKind.value ? `lexora-artifact://media/${encodeURIComponent(props.artifact.artifactId)}?v=${encodeURIComponent(props.artifact.updatedAt)}` : null)
const imageResolver = computed(() => props.resolveTaskFile && props.artifact.kind === 'file'
  ? taskFileImageResolver({ conversationId: props.artifact.conversationId, path: props.artifact.path }, props.resolveTaskFile)
  : undefined)
const quoteSource = computed<BuddyArtifactQuote['source']>(() => ({
  kind: 'artifact',
  artifactId: props.artifact.artifactId,
  conversationId: props.artifact.conversationId,
  runId: props.artifact.runId,
  title: props.artifact.name,
  path: props.artifact.path,
  updatedAt: props.artifact.updatedAt,
  format: markdown.value && viewMode.value === 'preview' ? 'markdown' : 'source',
}))
const quoteOwnerKey = computed(() => JSON.stringify([props.tabId, props.artifact, viewMode.value]))
const selection = useResourceSelectionQuote({
  viewId: () => props.tabId,
  ownerKey: () => quoteOwnerKey.value,
  visible: () => props.visible,
  language: () => props.language,
})

const { t } = useBuddyI18n(() => props.language)
const { refreshText, failImage, previewError, openPreview, previewIndex, previewOpen, previewItems, previewUrl, textPreview, textPreviewError, textPreviewLoading } = useArtifactPreview({
  artifact: () => props.artifact,
  imageEnabled: () => image.value,
  textEnabled: () => handler.value ? handler.value.input === 'text' : isTextArtifactMimeType(props.artifact.mimeType),
  readText: () => props.readArtifactText,
})
const previewErrorKey = computed(() => image.value && viewMode.value === 'preview' ? previewError.value : textPreviewError.value)
const document = useTemplateRef<InstanceType<typeof DesktopDocumentContent>>('document')
useResourceQuoteReveal({
  viewId: () => props.tabId,
  identity: () => JSON.stringify(props.artifact),
  visible: () => props.visible,
  prepare: refreshText,
  ready: () => !textPreviewLoading.value && !!document.value?.ready,
  reveal: quote => document.value?.reveal(quote) ?? false,
})
watch(textPreview, selection.close, { flush: 'sync' })
</script>

<template>
  <section class="desktop-artifact-context-surface flex min-w-0 min-h-0 flex-1 flex-col bg-surface" @scroll.capture="selection.close">
    <DesktopArtifactToolbar v-model:view-mode="viewMode" :artifact="artifact" :language="language" :text-available="!!textPreview" :preview-available="markdown || image || !!mediaKind" />
    <BuddyImagePreview
      v-model:current="previewIndex"
      v-model:show="previewOpen"
      :language="language"
      :items="previewItems"
      :reference-image="referenceImage"
    />

    <div class="desktop-artifact-context-surface__viewport grid min-w-0 min-h-0 flex-1 overflow-auto bg-subtle p-4 place-items-center" :class="{ 'desktop-artifact-context-surface__viewport--document': (textPreview && (!image || viewMode === 'source')) || mediaKind }">
      <DesktopDocumentContent v-if="mediaKind && mediaUrl" :position="position" mode="preview" :name="artifact.name" :media-kind="mediaKind" :media-url="mediaUrl" :visible="visible" :language="language" :write-clipboard-text="writeClipboardText" @position="savePosition" />
      <button
        v-else-if="previewUrl && viewMode === 'preview'"
        class="desktop-artifact-context-surface__preview-trigger grid max-w-full max-h-full place-items-center border-0 bg-transparent p-0 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
        :class="{ 'w-full': artifact.mimeType === 'image/svg+xml' }"
        type="button"
        :aria-label="t('desktop.imagePreview.open', { name: artifact.name })"
        @click="openPreview"
      >
        <img
          :key="previewUrl"
          :alt="artifact.name"
          :src="previewUrl"
          @error="failImage"
        >
      </button>
      <div v-else-if="textPreviewLoading && (!image || viewMode === 'source')" class="desktop-artifact-context-surface__fallback grid max-w-96 gap-2 text-muted text-center">
        <NSpin size="small" />
        <span>{{ t('common.loading') }}</span>
      </div>
      <DesktopDocumentContent
        v-else-if="textPreview && (!image || viewMode === 'source')"
        ref="document" :position="position" :mode="markdown ? viewMode : 'source'" :name="artifact.name" :text="textPreview.text" :resolve-image="imageResolver" :language="language" :write-clipboard-text="writeClipboardText" :quote-source="selection.enabled ? quoteSource : undefined"
        :prepare-quote="selection.prepare" @position="savePosition"
      />
      <div v-else class="desktop-artifact-context-surface__fallback grid max-w-96 gap-2 text-muted text-center">
        <FolderIcon
          v-if="artifact.kind === 'directory'"
          class="desktop-artifact-context-surface__folder-icon"
        />
        <FileIcon v-else :name="artifact.name" size="preview" />
        <strong>{{ artifact.name }}</strong>
        <span v-if="artifact.kind === 'directory'" class="desktop-artifact-context-surface__path">
          {{ artifact.path }}
        </span>
        <span v-else role="status">{{ t(previewErrorKey ?? 'desktop.context.previewUnavailable') }}</span>
        <NButton v-if="previewErrorKey" size="small" @click="refreshText">
          {{ t('desktop.context.retry') }}
        </NButton>
      </div>
    </div>
    <ResourceSelectionQuoteMenu v-if="selection.enabled && textPreview" :selection="selection" :language="language" />
  </section>
</template>

<style scoped lang="scss">
.desktop-artifact-context-surface__viewport--document {
  display: flex;
  align-items: stretch;
  overflow: hidden;
  background: var(--buddy-surface-base);
  padding: 0;
}

.desktop-artifact-context-surface__preview-trigger {
  cursor: zoom-in;
}

.desktop-artifact-context-surface__folder-icon {
  width: 4rem;
  height: 4rem;
  object-fit: contain;
}

.desktop-artifact-context-surface__preview-trigger img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.desktop-artifact-context-surface__fallback {
  justify-items: center;
}

.desktop-artifact-context-surface__fallback strong {
  color: var(--buddy-text-primary);
  font-size: 0.82rem;
}

.desktop-artifact-context-surface__fallback span {
  font-size: 0.75rem;
}

.desktop-artifact-context-surface__fallback .desktop-artifact-context-surface__path {
  max-width: 100%;
  font-family: var(--buddy-font-mono, ui-monospace, monospace);
  overflow-wrap: anywhere;
}
</style>
