<script setup lang="ts">
import type { BuddyFileQuote, BuddyTextQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { JsonValue } from '@buddy-shared/workbench/workbenchState'
import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { DocumentReadingPosition } from '@/shared/ui/files/DesktopDocumentContent.vue'
import type { TextEditorPool } from '@/workbench/browser/TextEditorPool'
import type { TextModelPool } from '@/workbench/browser/TextModelPool'
import type { ResourceRef, WorkbenchView } from '@/workbench/common/workbench'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { Save20Regular } from '@vicons/fluent'
import { NButton, NSwitch } from 'naive-ui'
import { computed, onScopeDispose, shallowReactive, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import WorkbenchMenu from '@/shared/ui/contributions/WorkbenchMenu.vue'
import DesktopDocumentContent from '@/shared/ui/files/DesktopDocumentContent.vue'
import DesktopDocumentToolbar from '@/shared/ui/files/DesktopDocumentToolbar.vue'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import { fileDocumentModes, resolveFileDocumentMode } from '@/shared/ui/files/fileDocumentPresentation'
import { clearActiveHeading, setActiveHeading } from '@/shared/ui/markdown/markdownActiveHeading'
import { observeDesktopMonacoLayout } from '@/shared/ui/monaco/desktopMonacoLayout'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { revealMonacoQuote } from '@/shared/ui/selection/revealMonacoQuote'
import { registerMonacoResourceQuote } from '@/shared/ui/selection/useMonacoResourceQuote'
import { useResourceQuoteReveal } from '@/shared/ui/selection/useResourceQuoteReveal'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { desktopTypography } from '@/theme/desktopTypography'

import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { spaceFileImageResolver } from '../model/documentImageResolver'
import { fileOpeningHandler } from '../model/fileOpeningHandlers'
import { useFileOpening } from '../state/fileOpeningContext'
import { filePreviewRenderer } from './filePreviewRenderers'

const props = withDefaults(defineProps<{ view: WorkbenchView, models: TextModelPool, editors: TextEditorPool, language: 'zh-CN' | 'en-US', writeClipboardText: (text: string) => Promise<void>, toolbarTarget?: HTMLElement | null, visible?: boolean }>(), { visible: true })
const emit = defineEmits<{ openLink: [document: SpaceFileTarget, href: string] }>()
const { toolbarHost } = useContentWindowScope(() => props.toolbarTarget)
const { copies, controller, labels, autoSave } = useWorkbench()
const autoSaveSwitchTheme = { railWidthSmall: '26px', railHeightSmall: '14px', buttonWidthSmall: '10px', buttonHeightSmall: '10px' }
const autoSaveRevision = shallowRef(0)
if (autoSave)
  onScopeDispose(autoSave.subscribe(() => autoSaveRevision.value++))
const autoSaveEnabled = computed({
  get: () => {
    void autoSaveRevision.value
    return autoSave?.enabled ?? false
  },
  set: value => autoSave?.setEnabled(value),
})
const container = useTemplateRef<HTMLElement>('container')
let editor: Monaco.editor.IStandaloneCodeEditor | undefined
const { t } = useBuddyI18n(() => props.language)
function quoteSource(format: 'source' | 'markdown' = 'source'): BuddyFileQuote['source'] {
  return { kind: 'file', title: props.view.title, file: spaceFileTargetSchema.strip().parse(props.view.resource.data), format }
}
const failed = shallowRef(false)
const editorReady = shallowRef(false)
const editorLine = shallowRef<number | null>(null)
const editorVisibleRange = shallowRef<{ start: number, end: number } | null>(null)
const readingLine = computed(() => {
  const cursor = editorLine.value
  const range = editorVisibleRange.value
  if (cursor == null)
    return range?.start ?? null
  if (range && (cursor < range.start || cursor > range.end))
    return range.start
  return cursor
})
const document = useTemplateRef<InstanceType<typeof DesktopDocumentContent>>('document')
const copy = shallowRef(copies.get(props.view.resource))
const autoSaveStatus = computed(() => {
  void autoSaveRevision.value
  return autoSave?.status(props.view.resource) ?? 'off'
})
const saveStatusText = computed(() => {
  if (copy.value?.loading)
    return labels.value.loading
  switch (autoSaveStatus.value) {
    case 'waiting': return labels.value.autoSaveWaiting
    case 'saving': return labels.value.saving
    case 'saving-dirty': return labels.value.savingDirty
    case 'failed': return labels.value.autoSaveFailed
    case 'conflict': return labels.value.autoSaveConflict
    case 'recovered': return labels.value.autoSaveRecovered
    case 'blocked': return labels.value.autoSaveBlocked
    case 'paused': return labels.value.autoSavePaused
    default: return copy.value?.dirty ? labels.value.dirty : labels.value.saved
  }
})
const canSave = computed(() => !!copy.value && !copy.value.loading && !copy.value.saving && !copy.value.blocked && !copy.value.conflict && !!copy.value.dirty)
const saveDirty = computed(() => !!copy.value?.dirty && !copy.value?.saving)
const opening = useFileOpening()
const target = computed(() => spaceFileTargetSchema.strip().parse(props.view.resource.data))
const imageResolver = computed(() => spaceFileImageResolver(target.value))
const provider = computed(() => (opening?.resolve(props.view.title, 'inline') ?? resolveBuiltinFileOpening(props.view.title, 'inline')).provider)
const handler = computed(() => fileOpeningHandler(provider.value))
const previewRenderer = computed(() => filePreviewRenderer({ provider: provider.value, ownerId: props.view.id, target: target.value, source: 'working-copy', resourceReady: !!copy.value?.etag && !copy.value.blocked, text: copy.value?.text ?? '', name: props.view.title, visible: props.visible, language: props.language }))
const modes = computed(() => fileDocumentModes({ preview: handler.value?.input === 'text' && !!handler.value.preview, source: !!copy.value?.etag, edit: !!copy.value?.etag }))
const loadingCopy = computed(() => !copy.value || copy.value.loading)
const mode = computed({
  get: () => {
    const requested = props.view.state.mode ?? (props.view.state.preview === false ? 'edit' : undefined)
    if (loadingCopy.value && (requested === 'edit' || requested === 'source'))
      return requested
    return resolveFileDocumentMode(requested, modes.value)
  },
  set: value => controller.updateView(props.view.id, { state: { ...props.view.state, mode: value } }),
})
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
  if (change.scrollTop !== undefined) {
    readingPosition.scrollTop = change.scrollTop
    pendingReadingChange.scrollTop = change.scrollTop
  }
  if (change.scrollLeft !== undefined) {
    readingPosition.scrollLeft = change.scrollLeft
    pendingReadingChange.scrollLeft = change.scrollLeft
  }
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
})

function jumpToOutlineLine(line: number) {
  if (mode.value === 'preview')
    mode.value = 'source'
  const apply = () => {
    if (!editor)
      return false
    editor.revealLineNearTop(line, 1 as Monaco.editor.ScrollType)
    editor.setPosition({ lineNumber: line, column: 1 })
    editorLine.value = line
    updateVisibleRange(editor)
    return true
  }
  if (apply())
    return
  const stop = watch(editorReady, (ready) => {
    if (!ready)
      return
    apply()
    stop()
  }, { flush: 'post' })
}

function resourceIdentity(resource: ResourceRef): string {
  const { scheme, id, data } = resource
  return JSON.stringify([scheme, id, data.spaceId, data.directoryId, data.revision, data.path])
}
const identity = computed(() => resourceIdentity(props.view.resource))
const selection = useResourceSelectionQuote({
  viewId: () => props.view.id,
  ownerKey: () => JSON.stringify([props.view.id, identity.value, mode.value]),
  visible: () => props.visible,
  language: () => props.language,
})
function captureResource() {
  return { resource: spaceFileTargetSchema.strip().parse(props.view.resource.data) }
}
const viewId = computed(() => props.view.id)
function revealSource(quote: BuddyTextQuote) {
  return !!editor && revealMonacoQuote(editor, quote)
}
let findPending = false
function findInFile() {
  if (mode.value === 'preview')
    mode.value = 'source'
  if (editor)
    editor.trigger('toolbar', 'actions.find', null)
  else
    findPending = true
}
function updateVisibleRange(target?: Monaco.editor.IStandaloneCodeEditor | undefined) {
  const range = (target ?? editor)?.getVisibleRanges()[0]
  editorVisibleRange.value = range ? { start: range.startLineNumber, end: range.endLineNumber } : null
}

watch([editorReady, () => props.view.state.fileSelection, mode], ([ready, location, currentMode]) => {
  if (location && typeof location === 'object' && 'line' in location && currentMode === 'preview') {
    if (document.value?.revealLine(Number(location.line)))
      controller.updateView(props.view.id, { state: { ...props.view.state, fileSelection: null } })
    return
  }
  if (!ready || !editor)
    return
  if (location && typeof location === 'object' && 'line' in location && 'column' in location) {
    const line = Number(location.line)
    const column = Number(location.column)
    editor.setSelection({ startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column + Number('length' in location ? location.length : 0) })
    editor.revealLineNearTop(line, 1 as Monaco.editor.ScrollType)
    editorLine.value = line
    updateVisibleRange(editor)
    controller.updateView(props.view.id, { state: { ...props.view.state, fileSelection: null } })
  }
  if (findPending) {
    findPending = false
    findInFile()
  }
}, { flush: 'post' })
function publishActiveHeading(index: number | null) {
  setActiveHeading(props.view.id, index)
}
onScopeDispose(() => clearActiveHeading(props.view.id))
const attempt = shallowRef(0)
watch(identity, (_, __, onCleanup) => {
  const resource = props.view.resource
  let active = true
  failed.value = false
  editorLine.value = null
  editorVisibleRange.value = null
  copy.value = copies.get(resource)
  onCleanup(copies.onDidChangeResource(resource)(() => copy.value = copies.get(resource)).dispose)
  onCleanup(() => active = false)
  void copies.open(resource).catch(() => {
    if (active)
      failed.value = true
  })
}, { immediate: true })
watch([container, attempt, viewId, identity, () => props.visible], async ([element, , viewId, key, visible], _, onCleanup) => {
  const resource = props.view.resource
  let disposed = false
  let ownedEditor: Monaco.editor.IStandaloneCodeEditor | undefined
  let capture: ReturnType<typeof setTimeout> | undefined
  let release: (() => void) | undefined
  let releaseEditor: (() => void) | undefined
  let stopLayout: (() => void) | undefined
  const subscriptions: Monaco.IDisposable[] = []
  function state() {
    const view = controller.layout.views[viewId] ?? controller.navigation.find(viewId)?.view
    if (!view || resourceIdentity(view.resource) !== key)
      return
    const viewState = ownedEditor?.saveViewState()
    if (viewState)
      controller.updateView(viewId, { state: { ...view.state, editor: JSON.parse(JSON.stringify(viewState)) as JsonValue } })
  }
  function dispose(save = true) {
    if (disposed)
      return
    disposed = true
    clearTimeout(capture)
    stopLayout?.()
    try {
      if (save)
        state()
    }
    finally {
      if (editor === ownedEditor) {
        editor = undefined
        editorReady.value = false
      }
      for (const subscription of subscriptions)
        subscription.dispose()
      try {
        releaseEditor?.()
      }
      finally { release?.() }
    }
  }
  onCleanup(dispose)
  if (!element || !visible)
    return
  try {
    const lease = await props.models.acquire(resource)
    if (disposed) {
      lease.release()
      return
    }
    release = lease.release
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    if (disposed)
      return
    const dimension = { width: element.clientWidth, height: element.clientHeight }
    const editorLease = props.editors.acquire(lease.monaco, element, {
      model: lease.model,
      readOnly: mode.value !== 'edit' || copy.value?.blocked,
      domReadOnly: mode.value !== 'edit',
      automaticLayout: false,
      dimension,
      fontFamily: desktopTypography.value.mono,
      fontSize: 13,
      lineHeight: 21,
      minimap: { enabled: false },
      stickyScroll: { enabled: false },
      wordWrap: (props.view.state.wrap ?? controller.configuration.get('workbench.wordWrap')) ? 'on' : 'off',
      tabSize: Number(controller.configuration.get('workbench.tabSize') ?? 2),
      scrollBeyondLastLine: false,
      padding: { top: 12, bottom: 12 },
      contextmenu: true,
    })
    releaseEditor = editorLease.release
    ownedEditor = editorLease.editor
    editor = ownedEditor
    stopLayout = observeDesktopMonacoLayout(element, size => ownedEditor?.layout(size))
    if (selection.enabled)
      subscriptions.push(registerMonacoResourceQuote(ownedEditor, { label: () => t('desktop.chat.quoteSelection'), source: () => quoteSource(), prepare: selection.prepare }))
    if (props.view.state.editor)
      ownedEditor.restoreViewState(JSON.parse(JSON.stringify(props.view.state.editor)) as Monaco.editor.ICodeEditorViewState)
    editorLine.value = ownedEditor.getPosition()?.lineNumber ?? null
    updateVisibleRange(ownedEditor)
    editorReady.value = true
    const schedule = () => {
      if (disposed)
        return
      clearTimeout(capture)
      capture = setTimeout(state, 250)
    }
    subscriptions.push(
      ownedEditor.onDidChangeCursorPosition((event) => {
        editorLine.value = event.position.lineNumber
        updateVisibleRange(ownedEditor)
        schedule()
      }),
      ownedEditor.onDidScrollChange(() => {
        updateVisibleRange(ownedEditor)
        schedule()
      }),
    )
  }
  catch {
    const active = !disposed
    dispose(false)
    if (active)
      failed.value = true
  }
}, { immediate: true })
watch([mode, () => copy.value?.blocked], ([value, blocked]) => editor?.updateOptions({ readOnly: value !== 'edit' || blocked, domReadOnly: value !== 'edit' || blocked }))
useResourceQuoteReveal({
  viewId: () => props.view.id,
  identity: () => identity.value,
  visible: () => props.visible,
  ready: () => !!document.value?.ready,
  reveal: quote => document.value?.reveal(quote) ?? false,
})
watch(() => props.view.state.wrap, value => editor?.updateOptions({ wordWrap: (value ?? controller.configuration.get('workbench.wordWrap')) ? 'on' : 'off' }))
async function retry() {
  const key = identity.value
  const resource = props.view.resource
  failed.value = false
  try {
    await copies.open(resource)
    if (identity.value === key)
      attempt.value++
  }
  catch {
    if (identity.value === key)
      failed.value = true
  }
}
onScopeDispose(controller.configuration.subscribe(() => editor?.updateOptions({ wordWrap: (props.view.state.wrap ?? controller.configuration.get('workbench.wordWrap')) ? 'on' : 'off', tabSize: Number(controller.configuration.get('workbench.tabSize') ?? 2) })))
</script>

<template>
  <div class="file-editor flex flex-1 min-h-0 min-w-0 flex-col" :data-dirty="copy?.dirty">
    <Teleport v-if="visible" :to="toolbarHost ?? 'body'" :disabled="!toolbarHost">
      <DesktopDocumentToolbar v-model="mode" :name="String(view.resource.data.path)" :modes="modes" :language="language" :embedded="!!toolbarHost">
        <template #actions>
          <WorkbenchMenu target="resource.actions" :values="{ 'resource.scheme': view.resource.scheme }" :capture="captureResource" />
          <ContentWindowTooltip v-if="autoSave && mode === 'edit'" trigger="hover" :delay="350">
            <template #trigger>
              <NSwitch
                v-model:value="autoSaveEnabled" class="min-h-[24px]" size="small" :round="false" :rubber-band="false" :theme-overrides="autoSaveSwitchTheme"
                :aria-label="labels.autoSave" :disabled="!copy?.etag || copy.loading" :aria-disabled="!copy?.etag || copy.loading"
              />
            </template>
            {{ labels.autoSaveHint }}
          </ContentWindowTooltip>
          <DesktopFileAction v-if="mode === 'edit'" class="file-editor__save relative" :icon="Save20Regular" :size="18" :label="labels.save" :hint="saveDirty ? labels.dirty : labels.saved" :disabled="!canSave" @click="copies.save(view.resource)">
            <span v-if="canSave" class="file-editor__save-dot" aria-hidden="true" />
          </DesktopFileAction>
          <DesktopFileAction v-if="toolbarHost && modes.includes('source')" data-file-find icon="toolSearch" :label="t('desktop.files.find')" @click="findInFile" />
        </template>
      </DesktopDocumentToolbar>
    </Teleport>
    <section v-if="copy?.conflict" class="file-editor__conflict" role="alert">
      <p>{{ labels.conflict }}</p>
      <details><summary>{{ labels.diskVersion }}</summary><pre>{{ copy.conflict.text }}</pre></details>
      <button type="button" @click="copies.resolveConflict(view.resource, 'disk')">
        {{ labels.disk }}
      </button>
      <button type="button" @click="copies.resolveConflict(view.resource, 'local')">
        {{ labels.local }}
      </button>
    </section>
    <div v-if="(copy?.error && copy.error !== 'FILE_SAVE_FAILED') || failed" class="file-editor__error" role="alert">
      {{ copy?.error === 'FILE_NOT_FOUND' ? labels.fileMissing : labels.failed }} <button type="button" @click="retry">
        {{ labels.retry }}
      </button>
    </div>
    <ResourceSelectionQuoteMenu v-if="selection.enabled" :selection="selection" :language="language" />
    <DesktopDocumentContent
      ref="document" :source-ready="editorReady" :reveal-source="revealSource" :position="readingPosition" :active-line="readingLine"
      :mode="mode" :name="String(view.resource.data.path ?? view.title)" :text="copy?.text ?? ''" :resolve-image="imageResolver" :language="language" :write-clipboard-text="writeClipboardText"
      :quote-source="selection.enabled ? quoteSource('markdown') : undefined" :prepare-quote="selection.prepare" @scroll.capture="selection.close"
      @position="saveReadingPosition" @jump-to-line="jumpToOutlineLine" @active-heading="publishActiveHeading" @open-link="emit('openLink', target, $event)"
    >
      <template v-if="previewRenderer" #preview>
        <component :is="previewRenderer.component" v-bind="previewRenderer.props" @error="failed = true" />
      </template>
      <template #source>
        <div ref="container" class="file-editor__surface flex-1 min-h-0 min-w-0" data-testid="workbench-text-editor" />
      </template>
    </DesktopDocumentContent>
    <footer v-if="mode === 'edit' || copy?.dirty || copy?.saving || copy?.error === 'FILE_SAVE_FAILED'" class="file-editor__status">
      <span role="status">{{ saveStatusText }} · UTF-8</span>
      <NButton v-if="autoSave && (autoSaveStatus === 'failed' || autoSaveStatus === 'recovered')" size="tiny" secondary :loading="copy?.saving" :disabled="copy?.loading || copy?.blocked || !!copy?.conflict" @click="autoSave.retry(view.resource)">
        {{ autoSaveStatus === 'recovered' ? autoSaveEnabled ? labels.autoSaveResume : labels.save : labels.retry }}
      </NButton>
    </footer>
  </div>
</template>

<style scoped lang="scss">
.file-editor__surface {
  contain: size style;
}

.file-editor__surface :deep(.monaco-editor) {
  contain: strict;
}

.file-editor__surface :deep(.monaco-editor .find-widget) {
  --vscode-editorWidget-resizeBorder: transparent;
  --vscode-input-background: var(--buddy-surface-base);
  --vscode-input-foreground: var(--buddy-text-primary);
  --vscode-input-border: var(--buddy-border-subtle);
  --vscode-toolbar-hoverBackground: var(--buddy-state-hover);

  container: file-find / inline-size;
  background: var(--buddy-surface-raised);
  color: var(--buddy-text-secondary);
  border: 1px solid var(--buddy-border-subtle);
  border-radius: var(--buddy-menu-radius);
  box-shadow: var(--buddy-shadow-soft);
  transition: none;

  > .button.toggle.disabled + .find-part {
    margin-left: 0;
  }

  .button:not(.toggle) {
    width: 21px;
    height: 21px;
    padding: 0;
  }

  :is(.button, .monaco-custom-toggle):focus:not(:focus-visible) {
    outline: none;
  }

  .matchesCount {
    align-items: center;
    padding-top: 0;
  }

  @container file-find (width < 350px) {
    .matchesCount { display: none; }
  }

  @container file-find (width < 260px) {
    .find-part .controls { display: none; }
    .find-part .input { min-width: 100%; }
    .find-part .mirror { padding-right: 6px !important; }
    .replace-part > .monaco-findInput { flex-shrink: 1; min-width: 0; }
  }

  @container file-find (width < 210px) {
    .codicon-find-selection { display: none; }
  }
}

.file-editor__conflict button, .file-editor__error button { padding: 3px 7px; background: var(--buddy-state-hover); border: 1px solid var(--buddy-border-subtle); border-radius: 4px; color: var(--buddy-text-secondary); cursor: pointer; }

.file-editor__conflict, .file-editor__error { padding: 10px 14px; font-size: 12px; background: var(--buddy-state-hover); }
.file-editor__conflict pre { max-height: 150px; overflow: auto; white-space: pre-wrap; }
.file-editor__save-dot {
  position: absolute;
  top: 1px;
  right: 1px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--buddy-status-warning-solid);
  border: 1.5px solid var(--buddy-surface-base);
}
.file-editor__status { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 3px 12px; color: var(--buddy-text-secondary); border-top: 1px solid var(--buddy-border-subtle); font-size: 10px; }
.file-editor__status span { overflow-wrap: anywhere; }
</style>
