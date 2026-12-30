<script setup lang="ts">
import type { VirtualListInst } from 'naive-ui'
import type { ExplorerNode, ExplorerRow as TreeRow } from './treeCollection'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NVirtualList } from 'naive-ui'
import { nextTick, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import ExplorerRow from './ExplorerRow.vue'
import { useTreeNavigation } from './useTreeNavigation'

const props = defineProps<{
  language: BuddyLocale
  nodes: readonly ExplorerNode[]
  selectedKey: string | null
  anchorReady?: boolean
  reveal?: { path: string, kind?: ExplorerNode['kind'] }
  loadingKeys?: ReadonlySet<string>
  load?: (node: ExplorerNode) => Promise<void>
}>()
const emit = defineEmits<{ select: [key: string], contextmenu: [node: ExplorerNode | null, event: MouseEvent], command: [command: string, node: ExplorerNode | null], revealed: [] }>()
const expandedKeys = defineModel<string[]>('expandedKeys', { required: true })
const anchor = defineModel<{ key: string, offset: number } | null>('anchor')
const rowHeight = 24
const padding = 4
const trackAnchor = anchor.value !== undefined
let restorePending = trackAnchor
const list = useTemplateRef<VirtualListInst>('list')
const tree = useTemplateRef<HTMLElement>('tree')
const id = useId()
const { t } = useBuddyI18n(() => props.language)
const navigation = useTreeNavigation({
  nodes: () => props.nodes,
  expanded: expandedKeys,
  selected: () => props.selectedKey,
  load: node => props.load?.(node) ?? Promise.resolve(),
  open: key => emit('select', key),
  scroll: (key) => {
    if (props.reveal?.path === key)
      return
    if (restorePending || props.reveal) {
      finishReveal()
      if (anchor.value)
        anchor.value = null
    }
    void nextTick(() => list.value?.scrollTo({ key }))
  },
})
const { rows, expanded, focused, pending } = navigation

function finishReveal() {
  restorePending = false
  if (props.reveal)
    emit('revealed')
}

if (trackAnchor) {
  watch([list, () => props.anchorReady, () => props.reveal, rows], ([instance, ready, reveal, items], [, , previous]) => {
    if (reveal && reveal !== previous)
      restorePending = true
    if (!restorePending || !instance || !ready)
      return
    if (reveal) {
      if (reveal.path && !items.some(row => row.key === reveal.path && !row.node.disabled && (!reveal.kind || row.node.kind === reveal.kind)))
        return
      if (reveal.path)
        navigation.focus(reveal.path)
      instance.scrollTo(reveal.path ? { key: reveal.path } : { top: 0 })
      finishReveal()
      return
    }
    restorePending = false
    const saved = anchor.value
    if (!saved)
      return
    const index = items.findIndex(row => row.key === saved.key && !row.node.disabled)
    if (index < 0)
      anchor.value = null
    else
      instance.scrollTo({ top: padding + index * rowHeight + saved.offset })
  }, { flush: 'post' })
}

function recordScroll(event: Event) {
  const top = (event.target as HTMLElement).scrollTop - padding
  if (!props.anchorReady && top < 0)
    return
  if (restorePending)
    finishReveal()
  const row = rows.value[Math.floor(top / rowHeight)]
  const offset = top % rowHeight
  if (!row || row.node.disabled) {
    if (anchor.value)
      anchor.value = null
  }
  else if (anchor.value?.key !== row.key || anchor.value.offset !== offset) {
    anchor.value = { key: row.key, offset }
  }
}
function statusLabel(node: ExplorerNode) {
  return node.changeType ? t(`desktop.context.changeType.${node.changeType}`) : undefined
}
const rowId = (key: string) => `${id}-${encodeURIComponent(key)}`
function activate(row: TreeRow) {
  tree.value?.focus({ preventScroll: true })
  navigation.activate(row)
}
function toggle(row: TreeRow) {
  navigation.focus(row.key)
  tree.value?.focus({ preventScroll: true })
  void navigation.toggle(row.node)
}
function contextmenu(row: TreeRow, event: MouseEvent) {
  navigation.focus(row.key)
  tree.value?.focus({ preventScroll: true })
  emit('contextmenu', row.node, event)
}
function keydown(event: KeyboardEvent) {
  const node = rows.value.find(row => row.key === focused.value)?.node ?? null
  const modifier = event.ctrlKey || event.metaKey
  const command = event.key === 'F2' ? 'rename' : event.key === 'Delete' ? 'trash' : modifier && ['c', 'x', 'v'].includes(event.key.toLowerCase()) ? ({ c: 'copy', x: 'cut', v: 'paste' }[event.key.toLowerCase()]) : undefined
  if (command) {
    event.preventDefault()
    emit('command', command, node)
    return
  }
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    event.preventDefault()
    const rect = tree.value?.getBoundingClientRect()
    emit('contextmenu', node, new MouseEvent('contextmenu', { clientX: (rect?.left ?? 0) + 24, clientY: (rect?.top ?? 0) + 24 }))
    return
  }
  navigation.keydown(event)
}
</script>

<template>
  <div ref="tree" role="tree" tabindex="0" :aria-label="t('desktop.context.files')" :aria-activedescendant="focused ? rowId(focused) : undefined" class="explorer-tree min-h-0 flex-1" data-testid="context-file-tree" @keydown="keydown" @contextmenu.prevent="emit('contextmenu', null, $event)">
    <NVirtualList ref="list" :items="rows" :item-size="rowHeight" :padding-top="padding" :padding-bottom="padding" :on-scroll="trackAnchor ? recordScroll : undefined" class="explorer-list">
      <template #default="{ item }">
        <ExplorerRow :id="rowId(item.key)" :key="item.key" :row="item" :expanded="expanded.has(item.key)" :focused="focused === item.key" :selected="selectedKey === item.key" :loading="pending.has(item.key) || !!loadingKeys?.has(item.key)" :status-label="statusLabel(item.node)" @activate="activate(item)" @toggle="toggle(item)" @contextmenu="contextmenu(item, $event)" />
      </template>
    </NVirtualList>
  </div>
</template>

<style scoped lang="scss">
.explorer-tree { outline: none; overflow: hidden; }
.explorer-list { height: 100%; }
.explorer-tree:focus-within :deep(.explorer-row.is-focused) { outline: 1px solid var(--buddy-accent-solid); outline-offset: -1px; }
.explorer-tree:focus-within :deep(.explorer-row.is-selected) { background: color-mix(in srgb, var(--buddy-accent-solid) 18%, transparent); }
</style>
