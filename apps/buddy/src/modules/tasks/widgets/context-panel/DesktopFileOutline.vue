<script setup lang="ts">
import type { FileSymbol } from './fileOutline'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ResourceRef } from '@/workbench/common/workbench'
import { ChevronRight16Regular, Code16Regular, Cube16Regular, MathFormula16Regular, NumberSymbol16Regular } from '@vicons/fluent'
import { NSpin, NVirtualList } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { readFileOutline } from './fileOutline'

const props = defineProps<{ resource: ResourceRef, language: BuddyLocale }>()
const emit = defineEmits<{ jump: [location: { line: number, column: number, length: number }] }>()
const { t } = useBuddyI18n(() => props.language)
const { copies } = useWorkbench()
const show = shallowRef(false)
const loading = shallowRef(false)
const symbols = shallowRef<FileSymbol[]>([])
const folded = shallowRef(new Set<number>())
const active = shallowRef(0)
const list = useTemplateRef<InstanceType<typeof NVirtualList>>('list')
const menu = useTemplateRef<HTMLElement>('menu')
const icons = { type: Cube16Regular, value: Code16Regular, function: MathFormula16Regular, heading: NumberSymbol16Regular }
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
watch(show, async (open, _, cleanup) => {
  if (!open)
    return
  const abort = new AbortController()
  const subscription = copies.onDidChangeResource(props.resource)((event) => {
    if (event.kind === 'released' || event.copy.contentVersion !== event.previous?.contentVersion)
      show.value = false
  })
  cleanup(() => {
    abort.abort()
    subscription.dispose()
  })
  active.value = 0
  const copy = copies.get(props.resource)
  const current = copy && `${copy.incarnation}:${copy.contentVersion}`
  if (!copy || !current || copy.loading || !copy.etag) {
    show.value = false
    return
  }
  if (current === version)
    return
  loading.value = true
  try {
    const result = await readFileOutline(String(props.resource.data.path), copy.text, abort.signal)
    if (!abort.signal.aborted) {
      symbols.value = result
      folded.value = new Set()
      version = current
    }
  }
  catch {
    symbols.value = []
  }
  finally {
    if (!abort.signal.aborted)
      loading.value = false
  }
})
watch(menu, value => value?.focus({ preventScroll: true }), { flush: 'post' })
function toggle(key: number) {
  const next = new Set(folded.value)
  if (!next.delete(key))
    next.add(key)
  folded.value = next
  active.value = rows.value.findIndex(row => row.key === key)
}
function select(item?: FileSymbol) {
  if (!item)
    return
  show.value = false
  emit('jump', { line: item.line, column: item.column, length: item.length })
}
function keyboard(event: KeyboardEvent) {
  const row = rows.value[active.value]
  if (event.key === 'Escape') {
    show.value = false
    return
  }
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
      toggle(row.key)
  }
  else {
    return
  }
  event.preventDefault()
  event.stopPropagation()
}
defineExpose({ open: () => show.value = true })
</script>

<template>
  <ContentWindowPopover v-model:show="show" trigger="click" placement="bottom-start" :show-arrow="false" :theme-overrides="{ padding: '4px' }">
    <template #trigger>
      <button type="button" class="ui-focus-ring inline-flex flex-none items-center gap-[3px] text-muted cursor-pointer p-0 pr-[5px] bg-transparent border-0 rounded-[3px] hover:(text-fg bg-hover)" :aria-label="t('desktop.files.outline')" :aria-expanded="show">
        <DesktopIcon :component="ChevronRight16Regular" :size="12" />
        <span class="leading-none tracking-wider">…</span>
      </button>
    </template>
    <div ref="menu" class="file-outline outline-none" tabindex="-1" @keydown="keyboard">
      <div v-if="loading || !rows.length" class="grid place-items-center text-muted h-[36px]">
        <NSpin v-if="loading" :size="14" />
        <span v-else>{{ t('desktop.files.noSymbols') }}</span>
      </div>
      <NVirtualList v-else ref="list" :style="{ height: `min(45vh, ${Math.min(rows.length * 25, 350)}px)` }" :items="rows" :item-size="25" role="tree">
        <template #default="{ item, index }">
          <div role="treeitem" :aria-level="item.depth + 1" :aria-selected="active === index" :aria-expanded="item.branch ? !folded.has(item.key) : undefined" class="flex items-center rounded-[4px] cursor-pointer h-[25px] gap-[5px] pr-2 aria-selected:bg-selected" :style="{ paddingLeft: `${Math.min(8, item.depth) * 14 + 2}px` }" @mousemove="active = index" @click="select(item)">
            <button v-if="item.branch" type="button" tabindex="-1" :aria-label="item.name" class="flex flex-none items-center justify-center w-[16px] p-0 h-full text-muted border-0 bg-transparent cursor-pointer" @click.stop="toggle(item.key)">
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
  </ContentWindowPopover>
</template>

<style scoped>
.file-outline { width: min(350px, calc(100vw - 36px)); font-size: 12px; }
</style>
