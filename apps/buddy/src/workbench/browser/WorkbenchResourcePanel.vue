<script setup lang="ts" generic="Tab extends { id: string, title: string, icon?: string, tooltip?: string, dirty?: boolean, pinned?: boolean, movable?: boolean }">
import type { ContentWindowPlacement } from '@buddy-electron/shared/desktopApi'
import type { DragEndEvent, DragMoveEvent, DragStartEvent } from '@dnd-kit/vue'
import type { ResourceGroupMenu } from './useResourcePanelMenu'
import type { WorkbenchLauncherAction } from './useWorkbenchLaunchers'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { LiveDetachHandle, TabDragSource } from '@/platform/desktop/chromeTabDrag'
import { configure } from '@dnd-kit/abstract'
import { AutoScroller, Cursor, Feedback, PointerActivationConstraints, PreventSelection } from '@dnd-kit/dom'
import { DragDropProvider } from '@dnd-kit/vue'
import { Add20Regular, Checkmark16Regular, ChevronDown16Regular, Dismiss16Regular } from '@vicons/fluent'
import { useResizeObserver } from '@vueuse/core'
import { NDropdown } from 'naive-ui'
import { computed, nextTick, onScopeDispose, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { chromeTabDrag } from '@/platform/desktop/chromeTabDrag'
import { contentWindowDrag, vContentWindowDrop } from '@/platform/desktop/contentWindowDrag'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { useContentTabDrag } from '@/platform/desktop/useContentTabDrag'
import { useContentWindowPopup } from '@/platform/desktop/useContentWindowPopup'
import { scrollWheelHorizontally } from '@/shared/lib/scrollWheelHorizontally'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { ContentWindowPointerSensor } from './contentWindowPointerSensor'
import { useResourcePanelMenu } from './useResourcePanelMenu'
import { useResourceTabOverflow } from './useResourceTabOverflow'
import WorkbenchLauncherIcon from './WorkbenchLauncherIcon.vue'
import WorkbenchResourcePanelActions from './WorkbenchResourcePanelActions.vue'
import WorkbenchResourcePanelTab from './WorkbenchResourcePanelTab.vue'
import './resourcePanelMenu.scss'

const props = defineProps<{
  activeTabId: string | null
  presentationPending?: boolean
  groupId?: string
  acceptsTab?: (id: string, beforeId: string | null) => boolean
  detachTabLive?: (tabId: string, placement: ContentWindowPlacement) => Promise<LiveDetachHandle | null>
  windows?: readonly { id: string, title: string }[]
  actions: readonly WorkbenchLauncherAction[]
  language: BuddyLocale
  tabs: readonly Tab[]
}>()
const emit = defineEmits<{
  add: [id: string]
  closeTab: [tabId: string]
  closeTabs: [tabIds: readonly string[]]
  moveTab: [tabId: string, targetId: string]
  transferTab: [tabId: string, groupId: string, beforeId?: string | null, placement?: ContentWindowPlacement]
  transferGroup: [groupId: string]
  pinTab: [tabId: string, pinned: boolean]
  selectTab: [tabId: string]
}>()
defineSlots<{ 'default'?: () => unknown, 'header-actions'?: (props: { groupMenu: ResourceGroupMenu }) => unknown, 'toolbar'?: () => unknown, 'icon'?: (props: { tab: Tab }) => unknown }>()
const { t } = useBuddyI18n(() => props.language)
const selectedTabId = computed(() => props.presentationPending ? null : props.activeTabId)
const panelId = `context-${useId()}`
const menuOpen = shallowRef(false)
const tabsScrollRoot = useTemplateRef<HTMLElement>('tabsScrollRoot')
const overflowTrigger = useTemplateRef<HTMLButtonElement>('overflowTrigger')
const overflowMenu = useTemplateRef<HTMLElement>('overflowMenu')
const overflowOpen = shallowRef(false)
const { overflow, fadeLeft, fadeRight } = useResourceTabOverflow(tabsScrollRoot, overflowTrigger, () => props.tabs.length)
const overflowLabel = computed(() => props.language === 'en-US' ? 'All tabs' : '全部标签页')
watch(overflow, (visible) => {
  if (!visible)
    overflowOpen.value = false
})
watch([overflowOpen, overflowMenu], ([open, menu]) => {
  if (open && menu)
    (menu.querySelector<HTMLButtonElement>('button[aria-current="true"]') ?? menu.querySelector('button'))?.focus()
}, { flush: 'post' })
function dismissOverflow() {
  overflowOpen.value = false
  overflowTrigger.value?.focus()
}
function selectOverflowTab(id: string) {
  dismissOverflow()
  emit('selectTab', id)
  void revealActiveTab()
}
function navigateOverflow(event: KeyboardEvent) {
  const buttons = overflowMenu.value?.querySelectorAll<HTMLButtonElement>('button[aria-current]')
  if (!buttons?.length || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))
    return
  event.preventDefault()
  const index = [...buttons].findIndex(button => button.parentElement?.contains(event.target as Node))
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
  buttons[next]?.focus()
}
const tabMenu = useResourcePanelMenu({
  tabs: () => props.tabs,
  group: () => props.groupId,
  windows: () => props.windows ?? [],
  transfer: (id, target) => emit('transferTab', id, target),
  transferGroup: target => emit('transferGroup', target),
  language: () => props.language,
  close: id => emit('closeTab', id),
  closeMany: ids => emit('closeTabs', ids),
  pin: (id, pinned) => emit('pinTab', id, pinned),
  move: (id, targetId) => {
    emit('moveTab', id, targetId)
    void nextTick(() => tabsScrollRoot.value?.ownerDocument.getElementById(`${panelId}-${id}`)?.focus())
  },
})
const { preview, groupMenu } = tabMenu
const { overlayTarget, marker } = useContentWindowPopup(tabMenu.show, tabMenu.dismiss, undefined, true)
const tabMenuPlacement = computed(() => {
  const host = tabsScrollRoot.value?.ownerDocument.defaultView
  if (!host)
    return 'bottom-start'
  const { x, y } = tabMenu.position.value
  return y > host.innerHeight / 2
    ? x > host.innerWidth / 2 ? 'top-end' : 'top-start'
    : x > host.innerWidth / 2 ? 'bottom-end' : 'bottom-start'
})
const sensors = [configure(ContentWindowPointerSensor, {
  activationConstraints: event => event.pointerType === 'touch'
    ? [new PointerActivationConstraints.Delay({ value: 300, tolerance: 6 })]
    : [new PointerActivationConstraints.Distance({ value: 6 })],
})]
const plugins = [AutoScroller, Cursor, PreventSelection, Feedback.configure({ feedback: 'clone', dropAnimation: null })]
interface DropHint { element: HTMLElement, id: string, edge: 'left' | 'right' }
let dropHint: DropHint | null = null
let windowDragStarted = false
let fallbackSource: Element | undefined
const tabSlots = computed(() => new Map(props.tabs.map((tab, index) => [tab.id, { index, pinned: !!tab.pinned }])))
function highlight(hint: DropHint | null) {
  if (hint?.element === dropHint?.element && hint?.edge === dropHint?.edge)
    return
  dropHint?.element.removeAttribute('data-drop-edge')
  if (hint)
    hint.element.dataset.dropEdge = hint.edge
  dropHint = hint
}
onScopeDispose(() => highlight(null))
const pinnedCount = computed(() => props.tabs.filter(tab => tab.pinned).length)
function dropAt(sourceId: unknown, element: Element | null | undefined): DropHint | null {
  const hit = element?.closest<HTMLElement>('[data-resource-tab]')
  if (!hit || !tabsScrollRoot.value?.contains(hit))
    return null
  const id = hit.dataset.resourceTab
  const source = typeof sourceId === 'string' ? tabSlots.value.get(sourceId) : undefined
  const target = id && tabSlots.value.get(id)
  if (!source || !target || !id || id === sourceId || source.pinned !== target.pinned)
    return null
  return { element: hit, id, edge: target.index < source.index ? 'left' : 'right' }
}
function tabDragSource(handle: Element): TabDragSource | null {
  const id = handle.closest<HTMLElement>('[data-resource-tab]')?.dataset.resourceTab
  const tab = props.tabs.find(tab => tab.id === id)
  if (!tab?.movable)
    return null
  const singleWindow = () => props.groupId !== 'main' && props.tabs.length === 1 && props.tabs[0]?.id === tab.id
  return {
    previewElement: () => tabsScrollRoot.value?.closest<HTMLElement>('.desktop-task-context-panel') ?? null,
    detachOnOutsideDrop: !singleWindow(),
    kind: 'context',
    title: tab.title,
    icon: tab.icon,
    reuseWindow: singleWindow,
    detachLive: props.detachTabLive ? placement => props.detachTabLive!(tab.id, placement) : undefined,
    move: (target, zone) => emit('transferTab', tab.id, target ?? 'new', zone.beforeId, zone.placement),
    localHover(_, hit) {
      highlight(dropAt(tab.id, hit))
    },
    localDrop(_, hit) {
      const hint = dropAt(tab.id, hit)
      if (hint)
        emit('moveTab', tab.id, hint.id)
    },
    clearPreview: () => highlight(null),
  }
}
const { pointerDown, dragStart: dragTabNative, startPointer, native: useNativeTabDrag } = useContentTabDrag(tabDragSource)
function dragStart(event: DragStartEvent) {
  const source = event.operation.source
  fallbackSource = source?.element
  fallbackSource?.setAttribute('data-tab-sort-source', '')
  windowDragStarted = startPointer(event.nativeEvent, source?.element)
}
function dragMove(event: DragMoveEvent) {
  if (windowDragStarted)
    return
  const { x, y } = event.to ?? event.operation.position.current
  highlight(dropAt(event.operation.source?.id, tabsScrollRoot.value?.ownerDocument.elementFromPoint(x, y)))
}
function dragEnd(event: DragEndEvent) {
  fallbackSource?.removeAttribute('data-tab-sort-source')
  fallbackSource = undefined
  highlight(null)
  if (windowDragStarted) {
    windowDragStarted = false
    contentWindowDrag.finishPointer(event.nativeEvent, event.canceled)
    return
  }
  const id = event.operation.source?.id
  if (event.canceled || typeof id !== 'string' || event.nativeEvent?.type !== 'pointerup')
    return
  const { clientX, clientY } = event.nativeEvent as PointerEvent
  const target = dropAt(id, tabsScrollRoot.value?.ownerDocument.elementFromPoint(clientX, clientY))
  if (target)
    emit('moveTab', id, target.id)
}
function open(id: string) {
  if (!props.actions.some(action => action.id === id && !action.disabled))
    return
  menuOpen.value = false
  emit('add', id)
}
async function navigateTab(event: KeyboardEvent, index: number) {
  if (tabMenu.show.value || event.isComposing || event.ctrlKey || event.metaKey || event.altKey)
    return
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    const tab = props.tabs[index]
    if (tab)
      tabMenu.open(tab.id, event)
    return
  }
  const next = event.key === 'ArrowLeft'
    ? (index + props.tabs.length - 1) % props.tabs.length
    : event.key === 'ArrowRight'
      ? (index + 1) % props.tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? props.tabs.length - 1 : null
  const tab = next === null ? null : props.tabs[next]
  if (!tab)
    return
  event.preventDefault()
  emit('selectTab', tab.id)
  await nextTick()
  tabsScrollRoot.value?.ownerDocument.getElementById(`${panelId}-${tab.id}`)?.focus()
}
async function revealActiveTab() {
  await nextTick()
  if (chromeTabDrag.active.value || contentWindowDrag.session.value)
    return
  tabsScrollRoot.value?.querySelector('[aria-selected="true"]')?.closest('.desktop-task-context-panel__tab')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
watch(selectedTabId, revealActiveTab)
useResizeObserver(tabsScrollRoot, revealActiveTab)
</script>

<template>
  <section class="desktop-task-context-panel flex w-full min-w-0 min-h-0 flex-col bg-surface" :class="groupId && groupId !== 'main' ? 'flex-1' : 'flex-none'" data-testid="task-context-panel" :data-context-group="groupId ?? 'main'" data-theme-surface="layout">
    <NDropdown :to="overlayTarget" :menu-props="() => marker" class="resource-panel-menu" role="menu" trigger="manual" :placement="tabMenuPlacement" :flip="!overlayTarget" :show="tabMenu.show.value" :x="tabMenu.position.value.x" :y="tabMenu.position.value.y" :options="tabMenu.entries.value" @clickoutside="tabMenu.clickOutside" @select="tabMenu.select" @update:show="show => !show && tabMenu.dismiss()" />
    <header v-content-window-drop="{ kind: 'context', acceptsTab }" data-content-tab-strip="context" class="desktop-task-context-panel__header flex min-w-0 flex-none items-stretch border-b-1 border-b-solid border-b-border bg-surface h-region-header" :style="{ '--tab-count': tabs.length }" data-theme-surface="header">
      <div v-if="tabs.length" ref="tabsScrollRoot" class="desktop-task-context-panel__tabs-scroll min-w-0 overflow-x-auto" :class="{ 'fade-left': fadeLeft, 'fade-right': fadeRight }" @wheel="scrollWheelHorizontally">
        <DragDropProvider :sensors="sensors" :plugins="plugins" @drag-start="dragStart" @drag-move="dragMove" @drag-end="dragEnd">
          <div class="desktop-task-context-panel__tabs flex w-full min-w-[calc(var(--tab-count)_*_5.5rem)] h-full items-center gap-1 py-0 px-[0.375rem]" role="tablist" :aria-label="t('desktop.context.tabCount', { count: tabs.length })">
            <WorkbenchResourcePanelTab v-for="(tab, index) in tabs" :key="tab.id" v-content-window-drop="{ kind: 'context', beforeId: tab.id }" :tab-id="tab.id" :movable="!useNativeTabDrag && (!!tab.movable || (tab.pinned ? pinnedCount : tabs.length - pinnedCount) > 1)" :data-pinned="!!tab.pinned" :data-preview-edge="preview?.move?.id === tab.id ? preview.move.edge : undefined" :data-preview-close="preview?.closing?.has(tab.id) || undefined" class="desktop-task-context-panel__tab relative h-8 min-w-22 max-w-56" :data-tab-index="index" :style="{ '--tab-index': index }" :class="{ 'is-active': tab.id === selectedTabId }" @contextmenu.prevent="tabMenu.open(tab.id, $event)">
              <div data-tab-face class="absolute inset-y-0 left-0 flex w-full items-center overflow-hidden rounded-icon" :class="tab.id === selectedTabId ? 'bg-nav-selected text-nav-foreground hover:bg-nav-selected-hover' : 'bg-transparent text-muted hover:(bg-hover text-strong)'">
                <ContentWindowTooltip :disabled="!tab.tooltip || tab.tooltip === tab.title" :delay="650" placement="bottom-start">
                  <template #trigger>
                    <button :id="`${panelId}-${tab.id}`" :draggable="useNativeTabDrag && !!tab.movable" class="desktop-task-context-panel__tab-select flex min-w-0 h-full flex-1 items-center gap-[0.375rem] border-0 bg-transparent text-inherit cursor-pointer pt-0 pr-[0.2rem] pb-0 pl-[0.625rem] text-left ui-focus-ring" role="tab" :aria-description="tab.tooltip" type="button" :tabindex="tab.id === activeTabId || (!activeTabId && index === 0) ? 0 : -1" :aria-controls="panelId" :aria-selected="tab.id === selectedTabId" @pointerdown.capture="pointerDown" @dragstart="dragTabNative" @keydown="navigateTab($event, index)" @auxclick.middle.prevent="emit('closeTab', tab.id)" @click="emit('selectTab', tab.id)">
                      <slot name="icon" :tab="tab" />
                      <span>{{ tab.title }}</span>
                      <span v-if="tab.dirty" class="flex-none" data-document-dirty :aria-label="language === 'en-US' ? 'Unsaved' : '未保存'">●</span>
                    </button>
                  </template>
                  <span class="block max-w-[min(26rem,80vw)] break-all">{{ tab.tooltip }}</span>
                </ContentWindowTooltip>
                <button class="desktop-task-context-panel__tab-close grid flex-none place-items-center border-0 rounded-icon bg-transparent cursor-pointer w-6 h-6 mr-1 ui-focus-ring" :class="tab.id === selectedTabId ? 'text-inherit hover:bg-nav-selected-hover' : 'text-muted hover:(bg-hover text-strong)'" type="button" :aria-label="tab.pinned ? t('desktop.context.unpin') : t('desktop.context.closeTab', { name: tab.title })" @click="tab.pinned ? emit('pinTab', tab.id, false) : emit('closeTab', tab.id)">
                  <DesktopIcon v-if="tab.pinned" name="windowPin" />
                  <DesktopIcon v-else :component="Dismiss16Regular" />
                </button>
              </div>
            </WorkbenchResourcePanelTab>
          </div>
        </DragDropProvider>
      </div>
      <ContentWindowPopover v-if="overflow" v-model:show="overflowOpen" over-browser trigger="click" placement="bottom-end" :show-arrow="false" :theme-overrides="{ padding: '4px' }">
        <template #trigger="triggerProps">
          <button v-bind="triggerProps" ref="overflowTrigger" class="desktop-task-context-panel__add grid w-8 h-8 flex-none self-center place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer" type="button" data-testid="resource-tabs-overflow" :aria-label="overflowLabel" :title="overflowLabel" :aria-expanded="overflowOpen" @keydown.down.prevent="overflowOpen = true" @keydown.esc="dismissOverflow">
            <DesktopIcon :component="ChevronDown16Regular" />
          </button>
        </template>
        <div ref="overflowMenu" class="desktop-task-context-panel__menu grid min-w-40 resource-tabs-menu" role="group" :aria-label="overflowLabel" data-testid="resource-tabs-menu" @keydown.esc.stop.prevent="dismissOverflow" @keydown="navigateOverflow">
          <div v-for="tab in tabs" :key="tab.id" class="resource-tab-row">
            <button type="button" :aria-current="tab.id === selectedTabId" :title="tab.tooltip || tab.title" @click="selectOverflowTab(tab.id)">
              <DesktopIcon :component="Checkmark16Regular" :style="{ visibility: tab.id === selectedTabId ? 'visible' : 'hidden' }" />
              <span>{{ tab.title }}</span>
              <span v-if="tab.dirty" :aria-label="language === 'en-US' ? 'Unsaved' : '未保存'">●</span>
            </button>
            <button type="button" :aria-label="tab.pinned ? t('desktop.context.unpin') : t('desktop.context.closeTab', { name: tab.title })" @click="tab.pinned ? emit('pinTab', tab.id, false) : emit('closeTab', tab.id)">
              <DesktopIcon v-if="tab.pinned" name="windowPin" />
              <DesktopIcon v-else :component="Dismiss16Regular" />
            </button>
          </div>
        </div>
      </ContentWindowPopover>
      <ContentWindowPopover v-if="tabs.length && actions.length" v-model:show="menuOpen" over-browser trigger="click" placement="bottom-start" :show-arrow="false" :theme-overrides="{ padding: '4px' }">
        <template #trigger="triggerProps">
          <button v-bind="triggerProps" class="desktop-task-context-panel__add grid w-8 h-8 flex-none self-center place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer" :class="{ 'is-open': menuOpen }" type="button" data-testid="context-add-tab" :aria-label="t('desktop.context.addTab')" :aria-expanded="menuOpen" aria-haspopup="menu">
            <DesktopIcon :component="Add20Regular" />
          </button>
        </template>
        <div class="desktop-task-context-panel__menu grid min-w-40" role="menu">
          <button v-for="entry in actions" :key="entry.id" type="button" role="menuitem" :disabled="entry.disabled" @click="open(entry.id)">
            <WorkbenchLauncherIcon :icon="entry.icon" />
            <span>{{ entry.label }}</span>
          </button>
        </div>
      </ContentWindowPopover>
      <div v-if="$slots['header-actions'] || (groupId && groupId !== 'main' && groupMenu.entries.length)" class="flex flex-none items-center mt-0 mr-[0.375rem] mb-0 ml-auto">
        <slot name="header-actions" :group-menu="groupMenu">
          <WorkbenchResourcePanelActions independent :language="language" :group-menu="groupMenu" />
        </slot>
      </div>
    </header>
    <div v-if="$slots.toolbar" class="flex min-w-0 flex-none min-h-[var(--buddy-context-toolbar-height)] items-center border-b-1 border-b-solid border-b-border">
      <slot name="toolbar" />
    </div>
    <div v-show="activeTabId" :id="panelId" class="flex flex-1 min-w-0 min-h-0 overflow-hidden" role="tabpanel" :aria-busy="presentationPending || undefined" :aria-labelledby="activeTabId ? `${panelId}-${activeTabId}` : undefined">
      <slot />
    </div>
    <div v-if="!activeTabId" class="grid min-w-0 min-h-0 flex-1 place-items-center">
      <div class="desktop-task-context-panel__launchers grid w-[min(70%,_26rem)] gap-[0.375rem]">
        <button v-for="entry in actions" :key="entry.id" type="button" :disabled="entry.disabled" :data-testid="`task-context-open-${entry.id}`" @click="open(entry.id)">
          <WorkbenchLauncherIcon :icon="entry.icon" />
          <span>{{ entry.label }}</span>
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.desktop-task-context-panel__tabs-scroll {
  flex: 0 1 calc(var(--tab-count) * 11rem);
  scrollbar-width: none;
}

.desktop-task-context-panel__tabs-scroll.fade-left { --fade-start: transparent; }
.desktop-task-context-panel__tabs-scroll.fade-right { --fade-end: transparent; }
.desktop-task-context-panel__tabs-scroll:is(.fade-left, .fade-right) {
  mask-image: linear-gradient(to right, var(--fade-start, black), black 1rem, black calc(100% - 1rem), var(--fade-end, black));
}
.resource-tabs-menu {
  width: min(18rem, 85vw);
  max-height: min(24rem, 60vh);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.resource-tab-row { display: flex; }
.resource-tab-row button:first-child { flex: 1; min-width: 0; }
.resource-tab-row button[aria-current='true'] { background: var(--buddy-state-hover); }
.resource-tab-row button > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.resource-tab-row :deep(.n-icon) { flex: none; }

:deep(.desktop-task-context-panel__tabs-scrollbar) {
  width: 100%;
  height: 100%;
}

.desktop-task-context-panel__tab {
  flex: 0 1 11rem;
}

.desktop-task-context-panel__tab[data-preview-edge]::after {
  content: '';
  position: absolute;
  inset-block: 5px;
  width: 2px;
  background: var(--buddy-accent-solid);
  border-radius: var(--buddy-radius-micro);
  pointer-events: none;
}
.desktop-task-context-panel__tab[data-preview-edge='left']::after { left: 0; }
.desktop-task-context-panel__tab[data-preview-edge='right']::after { right: 0; }
.desktop-task-context-panel__tab[data-preview-close] [data-tab-face],
.desktop-task-context-panel__tab[data-preview-close] .desktop-task-context-panel__tab-close {
  color: var(--buddy-status-warning-text);
}
.desktop-task-context-panel__tab [data-tab-face] {
  transition: background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);
}

.desktop-task-context-panel__tab[data-movable] .desktop-task-context-panel__tab-select {
  cursor: grab;
  touch-action: pan-x;
}
@media (hover: hover) {
  .desktop-task-context-panel__tab:not(:hover, :focus-within, .is-active, [data-pinned='true'], [data-preview-close]) .desktop-task-context-panel__tab-close {
    opacity: 0;
  }
}

.desktop-task-context-panel__tabs:has([data-content-pointer-drag], [data-content-insert], [data-tab-sort-source]) [data-tab-face] {
  transition: transform var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);
  pointer-events: none;
}
.desktop-task-context-panel__header[data-incoming-tab] .desktop-task-context-panel__tab-close {
  display: none;
}
.desktop-task-context-panel__header[data-incoming-tab='expanded'] .desktop-task-context-panel__tabs-scroll {
  overflow: visible;
  clip-path: inset(0 calc(-1 * var(--slot-overhang)) 0 0);
}
.desktop-task-context-panel__header[data-incoming-tab='expanded'] > :not(.desktop-task-context-panel__tabs-scroll) {
  visibility: hidden;
}
.desktop-task-context-panel__tab:has([data-content-pointer-drag]) [data-tab-face] {
  opacity: 0;
}
.desktop-task-context-panel__tab:is([data-tab-lifted], [data-tab-sort-source]) ~ .desktop-task-context-panel__tab:is([data-drop-edge='right'], :has(~ [data-drop-edge='right'])) [data-tab-face] {
  transform: translateX(calc(-100% - 0.25rem));
}
.desktop-task-context-panel__tab[data-drop-edge='left'] [data-tab-face],
.desktop-task-context-panel__tab[data-drop-edge='left'] ~ .desktop-task-context-panel__tab:has(~ :is([data-tab-lifted], [data-tab-sort-source])) [data-tab-face] {
  transform: translateX(calc(100% + 0.25rem));
}
.desktop-task-context-panel__tab[data-native-insert] [data-tab-face] {
  width: calc(100% - 24px);
  pointer-events: none;
}
.desktop-task-context-panel__tab[data-native-insert='before'] [data-tab-face] {
  transform: translateX(24px);
}
.desktop-task-context-panel__header[data-incoming-tab] [data-tab-face] {
  width: calc(100% - var(--tab-compression));
  transform: translateX(calc(var(--slot-offset) + (var(--first-visible-tab) - var(--tab-index)) * var(--tab-compression) + clamp(0, var(--tab-index) - var(--incoming-tab-index) + 1, 1) * var(--incoming-tab-step)));
}
@media (prefers-reduced-motion: reduce) {
  .desktop-task-context-panel__tabs .desktop-task-context-panel__tab [data-tab-face] {
    transition: none;
  }
}

.desktop-task-context-panel__tab-select span {
  overflow: hidden;
  font-size: 0.76rem;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desktop-task-context-panel__tab.is-active .desktop-task-context-panel__tab-select span {
  font-weight: 600;
}

.desktop-task-context-panel__tab-close :deep(.n-icon) {
  width: 0.875rem;
  height: 0.875rem;
  font-size: 0.875rem;
}
.desktop-task-context-panel__add:hover, .desktop-task-context-panel__add.is-open { background: var(--buddy-state-hover); color: var(--buddy-text-strong); }
.desktop-task-context-panel__add :deep(.n-icon) { transition: transform 150ms var(--buddy-motion-state-easing); }
.desktop-task-context-panel__add.is-open :deep(.n-icon) { transform: rotate(45deg); }
.desktop-task-context-panel__launchers button, .desktop-task-context-panel__menu button { display: flex; align-items: center; gap: 0.75rem; border: 0; border-radius: var(--buddy-icon-button-radius); background: transparent; color: var(--buddy-text-primary); cursor: pointer; padding: 0.75rem; font: inherit; text-align: left; }
.desktop-task-context-panel__launchers button:hover:not(:disabled), .desktop-task-context-panel__menu button:hover:not(:disabled) {
  background: var(--buddy-state-hover);
}
.desktop-task-context-panel__launchers button:disabled, .desktop-task-context-panel__menu button:disabled {
  color: var(--buddy-text-secondary);
  cursor: not-allowed;
  opacity: 0.6;
}
.desktop-task-context-panel__launchers :deep(.n-icon) { color: var(--buddy-text-secondary); }
.desktop-task-context-panel__menu button { min-height: 1.875rem; gap: 0.5rem; padding: 0.25rem 0.5rem; font-size: 0.75rem; line-height: 1.125rem; }
.desktop-task-context-panel__add:focus-visible, .desktop-task-context-panel__launchers button:focus-visible, .desktop-task-context-panel__menu button:focus-visible { outline: 2px solid var(--buddy-focus-ring); outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .desktop-task-context-panel__add :deep(.n-icon) { transition: none; } }
</style>
