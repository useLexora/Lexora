<script setup lang="ts">
import type { FileDocument } from '../../model/context-panel/taskContextPanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronRight16Regular, Dismiss16Regular, MoreHorizontal16Regular, TextWrap24Regular } from '@vicons/fluent'
import { useElementSize, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { scrollWheelHorizontally } from '@/shared/lib/scrollWheelHorizontally'
import { FileIcon } from '@/shared/ui/file-icon'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { documentKey } from '../../model/context-panel/fileDocuments'

const props = defineProps<{
  documents: readonly FileDocument[]
  active: FileDocument
  rootName: string
  dirty: ReadonlySet<string>
  language: BuddyLocale
}>()
const emit = defineEmits<{ select: [item: FileDocument], openInTab: [path: string], close: [items: FileDocument[]], reveal: [path: string, kind: 'file' | 'directory'], copy: [path: string] }>()
const wrap = defineModel<boolean>('wrap', { required: true })
const { t } = useBuddyI18n(() => props.language)
const bar = useTemplateRef<HTMLElement>('bar')
const { width } = useElementSize(bar)
const compact = computed(() => width.value < 460)
const scrolling = shallowRef(false)
const list = useTemplateRef<HTMLElement>('list')
const closingWidths = shallowRef<number[]>()
const pathMenu = shallowRef<{ x: number, y: number, item?: FileDocument }>({ x: 0, y: 0 })
const menuOpen = shallowRef(false)
const activeKey = computed(() => documentKey(props.active))
const activePath = computed(() => typeof props.active === 'string' ? props.active : props.active.path)
const tabs = computed(() => {
  const items = props.documents.map((item) => {
    const path = typeof item === 'string' ? item : item.path
    const group = typeof item === 'string' ? undefined : item.group
    const label = path.split('/').at(-1)!
    const suffix = typeof item === 'string' ? '' : ` (${t(`desktop.files.${item.status ?? item.group}`)})`
    return { key: documentKey(item), item, path, group, label, suffix, name: label + suffix }
  })
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { name } of items) {
    if (seen.has(name))
      duplicates.add(name)
    seen.add(name)
  }
  return items.map(tab => ({ ...tab, parent: duplicates.has(tab.name) ? tab.path.split('/').slice(0, -1).join('/') : '' }))
})
const crumbs = computed(() => {
  const parts = activePath.value.split('/')
  const segments = [props.rootName, ...parts].map((name, i) => ({ name, path: parts.slice(0, i).join('/') }))
  if (segments.length > 6)
    segments.splice(1, segments.length - 5, { name: '…', path: segments.at(-5)!.path })
  return segments
})
const options = computed(() => {
  const tools = pathMenu.value.item || !compact.value
    ? []
    : [
        ...width.value < 245 && bar.value?.querySelector('[data-file-find]') ? [{ key: 'find', label: t('desktop.files.find') }] : [],
        { key: 'wrap', label: t('desktop.context.wrap') },
        { key: 'tools-divider', type: 'divider' as const },
      ]
  return [
    ...tools,
    { key: 'openInTab', label: t('desktop.files.openInTab'), show: typeof (pathMenu.value.item ?? props.active) === 'string' },
    { key: 'copy', label: t('desktop.artifacts.copyPath') },
    { key: 'close-divider', type: 'divider' as const },
    { key: 'close', label: t('desktop.context.closeCurrent') },
    { key: 'others', label: t('desktop.context.closeOthers'), show: props.documents.length > 1 },
    { key: 'all', label: t('desktop.files.closeAll'), show: props.documents.length > 1 },
  ]
})
function openPathMenu(event: MouseEvent, item?: FileDocument) {
  pathMenu.value = { x: event.clientX, y: event.clientY, item }
  menuOpen.value = true
}
function menuAction(key: string) {
  const item = pathMenu.value.item ?? props.active
  const path = typeof item === 'string' ? item : item.path
  menuOpen.value = false
  if (key === 'find')
    bar.value?.querySelector<HTMLButtonElement>('[data-file-find]')?.click()
  else if (key === 'wrap')
    wrap.value = !wrap.value
  else if (key === 'openInTab')
    emit('openInTab', path)
  else if (key === 'copy')
    emit('copy', path)
  else if (key === 'close')
    emit('close', [item])
  else if (key === 'others')
    emit('close', props.documents.filter(entry => documentKey(item) !== documentKey(entry)))
  else if (key === 'all')
    emit('close', [...props.documents])
}
function close(item: FileDocument, event: MouseEvent) {
  if (event.detail && list.value && item !== props.documents.at(-1))
    closingWidths.value ??= Array.from(list.value.children, element => element.getBoundingClientRect().width)
  else
    closingWidths.value = undefined
  emit('close', [item])
}
function scroll() {
  if (closingWidths.value)
    return
  list.value?.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
useResizeObserver(list, scroll)
watch(closingWidths, scroll, { flush: 'post' })
watch([() => props.active, tabs, width, list], scroll, { flush: 'post' })
function cycle(delta: number) {
  const count = props.documents.length
  if (count < 2)
    return
  const next = (tabs.value.findIndex(tab => tab.key === activeKey.value) + delta + count) % count
  emit('select', props.documents[next]!)
  if (list.value?.matches(':focus-within'))
    void nextTick(() => list.value?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true }))
}
defineExpose({ cycle })
</script>

<template>
  <header ref="bar" class="file-tabs flex flex-none min-w-0 flex-col border-b-1 border-b-solid border-b-border bg-surface">
    <div class="file-tabs__bar flex items-center gap-[3px] min-w-0 px-[4px] pt-[3px]">
      <div ref="list" role="tablist" :aria-label="t('desktop.context.files')" class="file-tabs__list flex flex-1 min-w-0 gap-[2px]" :class="{ scrolling }" @mouseleave="closingWidths = undefined" @scroll="scrolling = true" @scrollend="scrolling = false" @wheel="scrollWheelHorizontally" @keydown.left.prevent="cycle(-1)" @keydown.right.prevent="cycle(1)">
        <div
          v-for="({ key, item, path, group, label, suffix, name, parent }, i) in tabs" :key="key" :style="closingWidths ? { width: `${closingWidths[i]}px` } : undefined" class="file-tab flex items-center gap-[3px] rounded-[4px] hover:bg-hover text-fg font-mono cursor-pointer"
          :class="{ 'bg-selected text-selected-fg': key === activeKey }"
          :data-file-tab="path" :data-file-diff="group" @click="closingWidths = undefined; emit('select', item)" @mousedown.middle.prevent @mousedown.right.prevent @auxclick.middle.prevent="close(item, $event)"
          @contextmenu.prevent="openPathMenu($event, item)"
        >
          <ContentWindowTooltip trigger="hover" :delay="500" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
            <template #trigger>
              <button type="button" role="tab" :aria-label="name" :aria-selected="key === activeKey" :tabindex="key === activeKey ? 0 : -1" class="select-none flex flex-auto min-w-0 overflow-hidden items-center gap-[5px] border-0 p-0 bg-transparent text-inherit cursor-pointer">
                <FileIcon :name="path" />
                <span class="truncate">{{ label }}</span>
                <span v-if="suffix" class="file-tab__suffix flex-none whitespace-nowrap">{{ suffix }}</span>
                <span v-if="parent" class="file-tab__parent text-muted text-[11px] truncate">{{ parent }}</span>
              </button>
            </template>
            {{ path }}{{ suffix }}
          </ContentWindowTooltip>
          <ContentWindowTooltip trigger="hover" :delay="500" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
            <template #trigger>
              <button type="button" class="file-tab__close grid place-items-center rounded-[4px] h-[18px] w-[18px] p-0 border-0 flex-none bg-transparent text-inherit cursor-pointer" :aria-label="t('desktop.context.closeTab', { name })" :class="{ 'is-dirty': !group && dirty.has(path) }" @mousedown.left.prevent @click.stop="close(item, $event)" @dblclick.stop>
                <DesktopIcon :component="Dismiss16Regular" :size="12" />
              </button>
            </template>
            {{ t('desktop.context.close') }}
          </ContentWindowTooltip>
        </div>
      </div>
      <div class="file-tabs__actions flex flex-none items-center">
        <slot />
        <DesktopFileAction v-if="!compact" :icon="TextWrap24Regular" :label="t('desktop.context.wrap')" :active="wrap" @click="wrap = !wrap" />
        <DesktopFileAction :icon="MoreHorizontal16Regular" :label="t('desktop.context.moreActions')" @click="openPathMenu" />
      </div>
    </div>
    <div class="file-crumbs flex items-center gap-[3px] text-[12px] text-muted font-mono pl-[9px] pr-[6px] pb-[2px]">
      <template v-for="(item, i) in crumbs" :key="item.path">
        <DesktopIcon v-if="i" :component="ChevronRight16Regular" :size="12" class="flex-none" aria-hidden="true" />
        <button type="button" :class="{ 'is-file': item.path === activePath }" class="truncate p-0 border-0 text-inherit bg-transparent cursor-pointer hover:text-strong" @click="emit('reveal', item.path, item.path === activePath ? 'file' : 'directory')">
          <FileIcon v-if="item.path === activePath" class="inline-block! align-middle mr-1" :name="item.path" />{{ item.name }}
        </button>
      </template>
      <slot name="outline" />
    </div>
    <ContentWindowDropdown v-model:show="menuOpen" :x="pathMenu.x" :y="pathMenu.y" :options="options" trigger="manual" placement="bottom-end" @select="menuAction" @clickoutside="menuOpen = false" />
  </header>
</template>

<style scoped lang="scss">
.file-tabs { container-type: inline-size; }
.file-tabs__list { height: 27px; overflow: auto hidden; scrollbar-width: auto; }
.file-tabs__list::-webkit-scrollbar { height: 3px; background: transparent; }
.file-tabs__list::-webkit-scrollbar-thumb { background: transparent; }
.file-tabs__list:is(:hover, :focus-within, .scrolling)::-webkit-scrollbar-thumb { background: color-mix(in srgb, currentColor 28%, transparent); }
.file-tabs__list::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, currentColor 48%, transparent); }
.file-tabs__actions { margin-bottom: 3px; }
.file-tab { flex: 0 0 auto; box-sizing: border-box; max-width: min(210px, 100%); height: 24px; padding: 0 3px 0 7px; font-size: 12px; }
.file-tab button, .file-crumbs button { font: inherit; }
.file-tab > button:focus-visible { outline: none; }
.file-tab:has(> [role=tab]:focus-visible) { box-shadow: inset 0 -2px var(--buddy-focus-ring); }
.file-tab[data-file-diff] {
  max-width: min(330px, 100%);
}
.file-tab :deep(.buddy-file-icon), .file-crumbs :deep(.buddy-file-icon) { width: 14px; height: 14px; }
.file-crumbs { line-height: 18px; font-size: 11px; }
.file-tabs__actions { max-width: calc(100% - 58px); overflow-x: auto; scrollbar-width: none; }
.file-tab__parent { direction: rtl; max-width: 72px; }
.file-tab__close {
  opacity: 0;
  line-height: 1;
}
.file-tab:hover .file-tab__close, .file-tab:focus-within .file-tab__close,
.file-tab:has([aria-selected=true]) .file-tab__close, .file-tab__close.is-dirty { opacity: 1; }
.file-tab__close:is(:hover, :focus-visible) { background: color-mix(in srgb, currentColor 10%, transparent); }
.file-tab__close.is-dirty:not(:hover)::after { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.file-tab__close.is-dirty:not(:hover) > * { display: none; }
.file-crumbs > button.is-file { flex-shrink: 0; max-width: 55%; color: var(--buddy-text-primary); }
@container (max-width: 244px) {
  .file-tabs__actions :deep([data-file-find]) { display: none; }
}
@container (max-width: 224px) {
  .file-crumbs, .file-tab__parent { display: none; }
  .file-tab { padding-left: 4px; gap: 2px; }
  .file-tab__suffix { display: none; }
  .file-tab :deep(.buddy-file-icon) { display: none; }
}
</style>
