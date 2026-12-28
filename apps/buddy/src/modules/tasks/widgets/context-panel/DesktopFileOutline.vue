<script setup lang="ts">
import type { FileSymbol } from './fileOutline'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ResourceRef } from '@/workbench/common/workbench'
import { ChevronRight16Regular, Code16Regular, Cube16Regular, MathFormula16Regular, NumberSymbol16Regular } from '@vicons/fluent'
import { NSpin, NVirtualList } from 'naive-ui'
import { computed, nextTick, onBeforeUnmount, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { activeHeadingOf } from '@/shared/ui/markdown/markdownActiveHeading'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { readFileOutline } from './fileOutline'
import { isOutlineDocumentPinned, outlineDocumentKey, setOutlineDocumentPinned } from './outlinePinState'

const props = withDefaults(defineProps<{ resource: ResourceRef, viewKey?: string, language: BuddyLocale, visible?: boolean }>(), { visible: true })
const emit = defineEmits<{ jump: [location: { line: number, column: number, length: number }] }>()
const { t } = useBuddyI18n(() => props.language)
const { copies } = useWorkbench()
const { ownerDocument, ownerWindow } = useContentWindowScope()
const documentKey = computed(() => outlineDocumentKey(props.resource))
const pinned = computed({
  get: () => isOutlineDocumentPinned(documentKey.value),
  set: value => setOutlineDocumentPinned(documentKey.value, value),
})
// User intent to keep the panel around: a pinned document reopens it after remount.
const wanted = shallowRef(pinned.value)
const show = computed(() => wanted.value && props.visible)
const opacity = shallowRef(1)
const position = shallowRef({ x: 0, y: 0 })
const loading = shallowRef(false)
const symbols = shallowRef<FileSymbol[]>([])
const folded = shallowRef(new Set<number>())
const active = shallowRef(0)
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const list = useTemplateRef<InstanceType<typeof NVirtualList>>('list')
const menu = useTemplateRef<HTMLElement>('menu')
const icons = { type: Cube16Regular, value: Code16Regular, function: MathFormula16Regular, heading: NumberSymbol16Regular }
const currentHeading = computed(() => activeHeadingOf(props.viewKey))
const rows = computed(() => {
  const rows = []
  let hidden = Infinity
  for (const [key, item] of symbols.value.entries()) {
    if (item.depth > hidden)
      continue
    hidden = folded.value.has(key) ? item.depth : Infinity
    rows.push({ key, ...item, branch: (symbols.value[key + 1]?.depth ?? 0) > item.depth })
  }
  return rows
})
let version = ''
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let outlineAbort: AbortController | undefined
let stopDrag: (() => void) | undefined

function close() {
  wanted.value = false
  pinned.value = false
}

watch(documentKey, () => {
  wanted.value = pinned.value
})

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function movePanelTo(x: number, y: number) {
  const win = ownerWindow.value
  const rect = menu.value?.getBoundingClientRect()
  const width = rect?.width ?? Math.min(350, win.innerWidth - 16)
  const height = rect?.height ?? 0
  position.value = {
    x: clamp(Math.round(x), 8, Math.max(8, win.innerWidth - width - 8)),
    y: clamp(Math.round(y), 8, Math.max(8, win.innerHeight - height - 8)),
  }
}

function placePanel() {
  const triggerRect = trigger.value?.getBoundingClientRect()
  if (!triggerRect)
    return
  const win = ownerWindow.value
  const rect = menu.value?.getBoundingClientRect()
  const height = rect?.height ?? 0
  const width = rect?.width ?? Math.min(350, win.innerWidth - 16)
  const left = clamp(triggerRect.left, 8, Math.max(8, win.innerWidth - width - 8))
  const below = triggerRect.bottom + 4
  const top = below + height <= win.innerHeight - 8 ? below : Math.max(8, triggerRect.top - height - 4)
  position.value = { x: Math.round(left), y: Math.round(top) }
}

function startDrag(event: PointerEvent) {
  if (event.button !== 0 || !menu.value)
    return
  event.preventDefault()
  event.stopPropagation()
  const rect = menu.value.getBoundingClientRect()
  const pointerId = event.pointerId
  const capture = event.currentTarget as HTMLElement | null
  capture?.setPointerCapture?.(pointerId)
  const offsetX = event.clientX - rect.left
  const offsetY = event.clientY - rect.top
  const win = ownerWindow.value
  const move = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId)
      return
    moveEvent.preventDefault()
    movePanelTo(moveEvent.clientX - offsetX, moveEvent.clientY - offsetY)
  }
  const stop = () => {
    win.removeEventListener('pointermove', move)
    win.removeEventListener('pointerup', stop)
    win.removeEventListener('pointercancel', stop)
    capture?.removeEventListener('lostpointercapture', stop)
    if (capture?.hasPointerCapture?.(pointerId))
      capture.releasePointerCapture(pointerId)
    stopDrag = undefined
  }
  stopDrag?.()
  capture?.addEventListener('lostpointercapture', stop)
  win.addEventListener('pointermove', move)
  win.addEventListener('pointerup', stop)
  win.addEventListener('pointercancel', stop)
  stopDrag = stop
}
onBeforeUnmount(() => {
  stopDrag?.()
  clearTimeout(refreshTimer)
  outlineAbort?.abort()
})

function toggle() {
  if (wanted.value) {
    close()
    return
  }
  pinned.value = false
  wanted.value = true
}

async function loadOutline(initial: boolean) {
  const copy = copies.get(props.resource)
  if (!copy || copy.loading || !copy.etag) {
    if (initial) {
      symbols.value = []
      loading.value = false
    }
    return
  }
  const current = `${copy.incarnation}:${copy.contentVersion}`
  if (current === version) {
    loading.value = false
    return
  }
  outlineAbort?.abort()
  const abort = new AbortController()
  outlineAbort = abort
  if (initial)
    loading.value = true
  try {
    const result = await readFileOutline(String(props.resource.data.path), copy.text, abort.signal)
    if (abort.signal.aborted || !show.value)
      return
    symbols.value = result
    if (initial)
      folded.value = new Set()
    version = current
    active.value = Math.min(active.value, Math.max(0, rows.value.length - 1))
  }
  catch {
    if (!abort.signal.aborted && initial)
      symbols.value = []
  }
  finally {
    if (!abort.signal.aborted && show.value && initial)
      loading.value = false
  }
}

function scheduleOutlineRefresh() {
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    void loadOutline(false)
  }, 120)
}

watch(show, async (open, _, cleanup) => {
  if (!open)
    return
  const doc = ownerDocument.value
  const win = ownerWindow.value
  const onPointerDown = (event: PointerEvent) => {
    if (pinned.value)
      return
    const target = event.target as Node | null
    if (target && (menu.value?.contains(target) || trigger.value?.contains(target)))
      return
    close()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }
  const onResize = () => {
    if (show.value)
      movePanelTo(position.value.x, position.value.y)
  }
  const subscription = copies.onDidChangeResource(props.resource)((event) => {
    if (event.kind === 'released') {
      close()
      return
    }
    if (event.copy.contentVersion !== event.previous?.contentVersion)
      scheduleOutlineRefresh()
  })
  cleanup(() => {
    clearTimeout(refreshTimer)
    outlineAbort?.abort()
    subscription.dispose()
    doc.removeEventListener('pointerdown', onPointerDown, true)
    win.removeEventListener('keydown', onKeyDown)
    win.removeEventListener('resize', onResize)
  })
  doc.addEventListener('pointerdown', onPointerDown, true)
  win.addEventListener('keydown', onKeyDown)
  win.addEventListener('resize', onResize)
  active.value = currentHeading.value ?? 0
  void nextTick(() => {
    menu.value?.focus({ preventScroll: true })
    placePanel()
  })
  await loadOutline(true)
  if (!show.value)
    return
  await nextTick()
  placePanel()
  syncActiveToCurrent()
}, { immediate: true })

watch(menu, value => value?.focus({ preventScroll: true }), { flush: 'post' })
function syncActiveToCurrent() {
  const index = rows.value.findIndex(row => row.key === currentHeading.value)
  if (index < 0)
    return
  active.value = index
  list.value?.scrollTo({ index })
}
function toggleFolder(key: number) {
  const next = new Set(folded.value)
  if (!next.delete(key))
    next.add(key)
  folded.value = next
  active.value = rows.value.findIndex(row => row.key === key)
}
function select(item?: FileSymbol) {
  if (!item)
    return
  if (!pinned.value)
    close()
  emit('jump', { line: item.line, column: item.column, length: item.length })
}
function keyboard(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    close()
    event.preventDefault()
    return
  }
  if ((event.target as Element | null)?.closest('[data-outline-toolbar], input'))
    return
  const row = rows.value[active.value]
  if (!row)
    return
  if (event.key === 'Enter') {
    select(row)
  }
  else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    active.value = (active.value + rows.value.length + (event.key === 'ArrowUp' ? -1 : 1)) % rows.value.length
    void nextTick(() => list.value?.scrollTo({ index: active.value }))
  }
  else if (row.branch && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    if (folded.value.has(row.key) === (event.key === 'ArrowRight'))
      toggleFolder(row.key)
  }
  else {
    return
  }
  event.preventDefault()
  event.stopPropagation()
}
defineExpose({
  open() {
    if (!wanted.value) {
      pinned.value = false
      wanted.value = true
    }
  },
})
</script>

<template>
  <ContentWindowTooltip :show="show ? false : undefined" :delay="350" :animated="false" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
    <template #trigger>
      <button
        ref="trigger"
        type="button"
        class="ui-focus-ring inline-flex flex-none items-center gap-[2px] text-muted cursor-pointer p-0 pr-[5px] bg-transparent border-0 rounded-[3px] hover:(text-fg bg-hover)"
        :aria-label="t('desktop.files.showOutline')"
        :aria-expanded="show"
        @click="toggle"
      >
        <DesktopIcon :component="ChevronRight16Regular" :size="12" />
        <DesktopIcon name="tableOfContents" :size="14" />
      </button>
    </template>
    {{ t('desktop.files.showOutline') }}
  </ContentWindowTooltip>
  <Teleport v-if="show" :to="ownerDocument.body">
    <div
      ref="menu"
      class="file-outline fixed z-9999 flex flex-col overflow-hidden border-1 border-solid border-border rounded-micro bg-raised text-fg shadow-overlay outline-none"
      :style="{ left: `${position.x}px`, top: `${position.y}px`, opacity }"
      tabindex="-1"
      role="dialog"
      :aria-label="t('desktop.files.outline')"
      @keydown="keyboard"
      @pointerdown.stop
    >
      <div data-outline-toolbar class="file-outline__toolbar flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b-1 border-b-solid border-b-border py-1.5 px-2">
        <button
          type="button"
          class="file-outline__tool flex items-center gap-1 border-0 rounded-[4px] bg-transparent text-muted text-[11px] cursor-pointer py-1 px-1.5 hover:(text-fg bg-hover)"
          :class="{ 'is-active': pinned }"
          :aria-pressed="pinned"
          :title="t('desktop.files.outlinePin')"
          @click="pinned = !pinned"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 17v5" />
            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
          </svg>
          <span>{{ t('desktop.files.outlinePin') }}</span>
        </button>
        <button
          type="button"
          class="file-outline__tool flex items-center gap-1 border-0 rounded-[4px] bg-transparent text-muted text-[11px] cursor-grab py-1 px-1.5 hover:(text-fg bg-hover)"
          :title="t('desktop.files.outlineDrag')"
          @pointerdown="startDrag"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 9l-3 3 3 3" />
            <path d="M9 5l3-3 3 3" />
            <path d="M15 19l-3 3-3-3" />
            <path d="M19 9l3 3-3 3" />
            <path d="M2 12h20" />
            <path d="M12 2v20" />
          </svg>
          <span>{{ t('desktop.files.outlineDrag') }}</span>
        </button>
        <label class="file-outline__opacity inline-flex min-w-0 items-center gap-1.5 text-muted text-[11px]">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z" />
          </svg>
          <span class="whitespace-nowrap">{{ t('desktop.files.outlineOpacity') }}</span>
          <input
            v-model.number="opacity"
            class="file-outline__slider min-w-[3.5rem] w-[4.5rem] cursor-pointer"
            type="range"
            min="0.35"
            max="1"
            step="0.05"
            :aria-label="t('desktop.files.outlineOpacity')"
          >
        </label>
      </div>
      <div v-if="loading || !rows.length" class="grid place-items-center text-muted h-[36px]">
        <NSpin v-if="loading" :size="14" />
        <span v-else>{{ t('desktop.files.noSymbols') }}</span>
      </div>
      <NVirtualList v-else ref="list" :style="{ height: `min(45vh, ${Math.min(rows.length * 25, 350)}px)` }" :items="rows" :item-size="25" role="tree">
        <template #default="{ item, index }">
          <div role="treeitem" :aria-level="item.depth + 1" :aria-selected="active === index" :aria-current="currentHeading === item.key ? 'location' : undefined" :aria-expanded="item.branch ? !folded.has(item.key) : undefined" class="file-outline__row flex items-center rounded-[4px] cursor-pointer h-[25px] gap-[5px] pr-2 aria-selected:bg-selected" :class="{ 'is-current': currentHeading === item.key }" :style="{ paddingLeft: `${Math.min(8, item.depth) * 14 + 2}px` }" @mousemove="active = index" @click="select(item)">
            <button v-if="item.branch" type="button" tabindex="-1" :aria-label="item.name" class="flex flex-none items-center justify-center w-[16px] p-0 h-full text-muted border-0 bg-transparent cursor-pointer" @click.stop="toggleFolder(item.key)">
              <DesktopIcon :component="ChevronRight16Regular" :size="13" :class="{ 'rotate-90': !folded.has(item.key) }" />
            </button>
            <span v-else class="w-[16px] flex-none" />
            <DesktopIcon :component="icons[item.kind]" :size="14" class="text-muted flex-none" />
            <span class="font-mono truncate">{{ item.name }}</span>
            <span class="ml-auto text-muted text-[10px]">{{ item.line }}</span>
          </div>
        </template>
      </NVirtualList>
    </div>
  </Teleport>
</template>

<style scoped>
.file-outline { width: min(350px, calc(100vw - 36px)); font-size: 12px; }
.file-outline__tool.is-active { color: var(--buddy-accent-text); background: var(--buddy-accent-surface-subtle); }
.file-outline__row.is-current { color: var(--buddy-accent-text); }
.file-outline__tool:focus-visible { outline: 2px solid var(--buddy-focus-ring); outline-offset: -2px; }
.file-outline__slider { accent-color: var(--buddy-accent-solid); }
</style>
