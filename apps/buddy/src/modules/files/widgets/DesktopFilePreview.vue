<script setup lang="ts">
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyFileQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { TaskFileTarget } from '@buddy-shared/files/taskFileApi'
import type { LocalSpaceFilePreview, SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { WorkbenchView } from '@/workbench/common/workbench'
import type { DocumentReadingPosition } from '@/shared/ui/files/DesktopDocumentContent.vue'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { taskFileTargetSchema } from '@buddy-shared/files/taskFileApi'
import { parseLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { computed, onScopeDispose, shallowReactive, shallowRef, useTemplateRef, watch } from 'vue'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import WorkbenchMenu from '@/shared/ui/contributions/WorkbenchMenu.vue'
import DesktopDocumentContent from '@/shared/ui/files/DesktopDocumentContent.vue'
import DesktopDocumentToolbar from '@/shared/ui/files/DesktopDocumentToolbar.vue'
import { fileDocumentModes, resolveFileDocumentMode } from '@/shared/ui/files/fileDocumentPresentation'
import DesktopFileLoading from '@/shared/ui/loading/DesktopFileLoading.vue'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { useResourceQuoteReveal } from '@/shared/ui/selection/useResourceQuoteReveal'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { useWorkbench } from '@/workbench/browser/workbenchContext'

import { spaceFileImageResolver, taskFileImageResolver } from '../model/documentImageResolver'
import { fileOpeningHandler } from '../model/fileOpeningHandlers'
import { useFileOpening } from '../state/fileOpeningContext'
import { filePreviewRenderer } from './filePreviewRenderers'

const props = withDefaults(defineProps<{ view: WorkbenchView, files: LocalChatApi['spaces'], taskFiles?: LocalChatApi['taskFiles'], language: 'zh-CN' | 'en-US', writeClipboardText: (text: string) => Promise<void>, toolbarTarget?: HTMLElement | null, visible?: boolean }>(), { visible: true })
const emit = defineEmits<{ openLink: [document: SpaceFileTarget | TaskFileTarget, href: string] }>()
const { toolbarHost } = useContentWindowScope(() => props.toolbarTarget)
const { labels, controller } = useWorkbench()
const preview = shallowRef<LocalSpaceFilePreview | null>(null)
const failed = shallowRef(false)
const missing = shallowRef(false)
const opening = useFileOpening()
const taskTarget = computed(() => props.view.resource.scheme === 'task-file' ? taskFileTargetSchema.parse({ conversationId: props.view.resource.data.conversationId, path: props.view.resource.data.path }) : null)
const target = computed(() => taskTarget.value ? null : spaceFileTargetSchema.strip().parse(props.view.resource.data))
const directory = computed(() => taskTarget.value !== null && props.view.resource.data.kind === 'directory')
const imageResolver = computed(() => taskTarget.value
  ? props.taskFiles && taskFileImageResolver(taskTarget.value, props.taskFiles.resolve)
  : target.value ? spaceFileImageResolver(target.value) : undefined)
const provider = computed(() => {
  const location = taskTarget.value ? 'standalone' : 'inline'
  const resolved = opening?.resolve(props.view.title, location) ?? resolveBuiltinFileOpening(props.view.title, location)
  return (taskTarget.value && typeof props.view.state.fileOpeningProvider === 'string' ? resolved.candidates.find(provider => provider.id === props.view.state.fileOpeningProvider) : null) ?? resolved.provider
})
const previewRenderer = computed(() => filePreviewRenderer({ provider: provider.value, ownerId: props.view.id, target: target.value, source: 'file', resourceReady: true, text: preview.value?.text ?? undefined, name: props.view.title, visible: props.visible, language: props.language }))
const modes = computed(() => fileDocumentModes({ preview: !!fileOpeningHandler(provider.value)?.preview, source: preview.value?.kind === 'text', edit: false }))
const mode = computed({ get: () => resolveFileDocumentMode(props.view.state.mode, modes.value), set: value => controller.updateView(props.view.id, { state: { ...props.view.state, mode: value } }) })
const quoteSource = computed<BuddyFileQuote['source'] | undefined>(() => target.value
  ? ({
      kind: 'file',
      title: props.view.title,
      file: target.value,
      format: mode.value === 'preview' ? 'markdown' : 'source',
    })
  : undefined)
const identity = computed(() => {
  const { scheme, id, data } = props.view.resource
  return JSON.stringify([scheme, id, data.conversationId, data.spaceId, data.directoryId, data.revision, data.path])
})
const selection = useResourceSelectionQuote({
  viewId: () => props.view.id,
  ownerKey: () => JSON.stringify([props.view.id, identity.value, mode.value]),
  visible: () => props.visible && target.value !== null,
  language: () => props.language,
})
const attempt = shallowRef(0)
watch([identity, attempt], async (_, __, onCleanup) => {
  let active = true
  onCleanup(() => active = false)
  preview.value = null
  failed.value = false
  missing.value = false
  if (directory.value)
    return
  try {
    const value = taskTarget.value && props.taskFiles
      ? await props.taskFiles.read(taskTarget.value)
      : await props.files.readFile(spaceFileTargetSchema.strip().parse(props.view.resource.data))
    if (active)
      preview.value = value
  }
  catch (error) {
    if (active) {
      failed.value = true
      missing.value = error instanceof Error && parseLocalChatPublicError(error.message)?.code === 'FILE_NOT_FOUND'
    }
  }
}, { immediate: true })
const document = useTemplateRef<InstanceType<typeof DesktopDocumentContent>>('document')
const readingPosition = shallowReactive<DocumentReadingPosition>({
  scrollTop: typeof props.view.state.previewScrollTop === 'number' ? props.view.state.previewScrollTop : undefined,
  scrollLeft: typeof props.view.state.previewScrollLeft === 'number' ? props.view.state.previewScrollLeft : undefined,
})
let previewScrollSave: ReturnType<typeof setTimeout> | undefined
let pendingReadingChange: Partial<DocumentReadingPosition> = {}
function writeReadingPosition(change: Partial<DocumentReadingPosition>) {
  const view = controller.layout.views[props.view.id] ?? controller.navigation.find(props.view.id)?.view
  if (!view)
    return
  controller.updateView(view.id, {
    state: {
      ...view.state,
      ...(change.scrollTop !== undefined ? { previewScrollTop: change.scrollTop } : {}),
      ...(change.scrollLeft !== undefined ? { previewScrollLeft: change.scrollLeft } : {}),
    },
  })
}
function saveReadingPosition(change: Partial<DocumentReadingPosition>) {
  Object.assign(readingPosition, change)
  if (change.scrollTop !== undefined)
    pendingReadingChange.scrollTop = change.scrollTop
  if (change.scrollLeft !== undefined)
    pendingReadingChange.scrollLeft = change.scrollLeft
  if (change.scrollTop === undefined && change.scrollLeft === undefined)
    return
  clearTimeout(previewScrollSave)
  previewScrollSave = setTimeout(() => {
    const pending = pendingReadingChange
    pendingReadingChange = {}
    writeReadingPosition(pending)
  }, 120)
}
onScopeDispose(() => {
  clearTimeout(previewScrollSave)
  const pending = pendingReadingChange
  pendingReadingChange = {}
  if (pending.scrollTop !== undefined || pending.scrollLeft !== undefined)
    writeReadingPosition(pending)
})
watch(() => [props.view.id, props.view.state.previewScrollTop, props.view.state.previewScrollLeft] as const, ([id, top, left], previous) => {
  const rebound = previous !== undefined && previous[0] !== id
  readingPosition.scrollTop = typeof top === 'number' ? top : rebound ? undefined : readingPosition.scrollTop
  readingPosition.scrollLeft = typeof left === 'number' ? left : rebound ? undefined : readingPosition.scrollLeft
  if (rebound) {
    readingPosition.source = undefined
    readingPosition.media = undefined
  }
}, { immediate: true })
useResourceQuoteReveal({
  viewId: () => props.view.id,
  identity: () => identity.value,
  visible: () => props.visible,
  prepare: () => attempt.value++,
  ready: () => !!preview.value && !!document.value?.ready,
  reveal: quote => document.value?.reveal(quote) ?? false,
})
function loadPreview() {
  attempt.value++
}
function openLink(href: string) {
  const file = taskTarget.value ?? target.value
  if (file)
    emit('openLink', file, href)
}
function captureResource() {
  return { resource: spaceFileTargetSchema.strip().parse(props.view.resource.data) }
}
</script>

<template>
  <div class="file-preview flex flex-1 flex-col min-h-0 overflow-auto">
    <Teleport v-if="visible" :to="toolbarHost ?? 'body'" :disabled="!toolbarHost">
      <DesktopDocumentToolbar v-model="mode" :name="String(view.resource.data.path)" :modes="modes" :language="language" :embedded="!!toolbarHost">
        <template #actions>
          <WorkbenchMenu v-if="target" target="resource.actions" :values="{ 'resource.scheme': view.resource.scheme }" :capture="captureResource" />
        </template>
      </DesktopDocumentToolbar>
    </Teleport>
    <div v-if="directory" class="grid gap-2 p-4 text-muted">
      <strong>{{ view.title }}</strong>
      <span>{{ view.resource.data.path }}</span>
    </div>
    <div v-else-if="failed" class="flex items-center gap-[8px] p-[12px] text-muted text-[12px]" role="alert">
      <span>{{ missing ? labels.fileMissing : labels.failed }}</span>
      <button type="button" class="file-preview__retry border-0 bg-transparent p-0 text-accent cursor-pointer underline text-[12px] hover:opacity-85" @click="loadPreview">
        {{ labels.retry }}
      </button>
    </div>
    <DesktopFileLoading v-else-if="!preview && !previewRenderer" :loading="true" :label="labels.loading" />
    <p v-else-if="!(mode === 'preview' && previewRenderer) && (preview?.kind === 'binary' || preview?.kind === 'oversized')" class="p-[16px] text-muted text-[13px]" role="status">
      {{ language === 'en-US' ? (preview.kind === 'oversized' ? 'This file is too large for the built-in preview.' : 'No available reader supports this file.') : (preview.kind === 'oversized' ? '文件超出内置预览的大小限制。' : '暂无可用阅读器支持此文件。') }}
    </p>
    <DesktopDocumentContent
      v-else
      ref="document" :mode="mode" :position="readingPosition" :name="String(view.resource.data.path ?? view.title)" :text="preview?.text" :image-url="preview?.imageUrl" :media-kind="preview?.kind === 'audio' || preview?.kind === 'video' ? preview.kind : null" :media-url="preview?.mediaUrl" :resolve-image="imageResolver" :visible="visible" :wrap="view.state.wrap !== false" :language="language" :write-clipboard-text="writeClipboardText"
      :quote-source="selection.enabled ? quoteSource : undefined" :prepare-quote="selection.prepare" @preview-error="failed = true" @scroll.capture="selection.close"
      @position="saveReadingPosition" @open-link="openLink"
    >
      <template v-if="previewRenderer" #preview>
        <component :is="previewRenderer.component" v-bind="previewRenderer.props" @error="failed = true" />
      </template>
    </DesktopDocumentContent>
    <ResourceSelectionQuoteMenu v-if="selection.enabled" :selection="selection" :language="language" />
  </div>
</template>
