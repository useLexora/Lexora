<script setup lang="ts">
import type { FileSymbol } from './fileOutline'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ResourceRef } from '@/workbench/common/workbench'
import { ChevronRight16Regular, Code16Regular, Cube16Regular, MathFormula16Regular } from '@vicons/fluent'
import { NSpin, NVirtualList } from 'naive-ui'
import { computed, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { activeHeadingOf } from '@/shared/ui/markdown/markdownActiveHeading'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { resourceKey } from '@/workbench/common/workbench'
import { readFileOutline } from './fileOutline'

const props = defineProps<{ resource: ResourceRef, viewKey: string, language: BuddyLocale }>()
const emit = defineEmits<{ select: [item: FileSymbol], close: [] }>()
const { t } = useBuddyI18n(() => props.language)
const { copies } = useWorkbench()
const icons = { heading: null, type: Cube16Regular, value: Code16Regular, function: MathFormula16Regular }
const list = useTemplateRef<InstanceType<typeof NVirtualList>>('list')
const id = useId()
const loading = shallowRef(true)
const symbols = shallowRef<FileSymbol[]>([])
const folded = shallowRef(new Set<number>())
const active = shallowRef(0)
const current = computed(() => activeHeadingOf(props.viewKey))
const rows = computed(() => {
  const result = []
  let hidden = Infinity
  for (const [key, item] of symbols.value.entries()) {
    if (item.depth > hidden)
      continue
    hidden = folded.value.has(key) ? item.depth : Infinity
    result.push({ key, ...item, icon: icons[item.kind], branch: (symbols.value[key + 1]?.depth ?? 0) > item.depth })
  }
  return result
})

watch(() => resourceKey(props.resource), (_, __, cleanup) => {
  const resource = props.resource
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
  async function load() {
    const copy = copies.get(resource)
    if (!copy || copy.loading || !copy.etag) {
      loading.value = !!copy?.loading
      symbols.value = []
      return
    }
    const abort = new AbortController()
    request = abort
    try {
      const result = await readFileOutline(String(resource.data.path), copy.text, abort.signal)
      if (!abort.signal.aborted)
        symbols.value = result
    }
    catch {
      if (!abort.signal.aborted)
        symbols.value = []
    }
    finally {
      if (!abort.signal.aborted)
        loading.value = false
    }
  }
  const subscription = copies.onDidChangeResource(resource)((event) => {
    if (event.kind === 'released') {
      emit('close')
      return
    }
    if (event.copy.contentVersion !== event.previous?.contentVersion || event.previous?.loading !== event.copy.loading) {
      request?.abort()
      clearTimeout(timer)
      timer = setTimeout(load, 120)
    }
  })
  cleanup(() => {
    clearTimeout(timer)
    request?.abort()
    subscription.dispose()
  })
  folded.value = new Set()
  active.value = 0
  void load()
}, { immediate: true })

watch([current, symbols], () => {
  const index = rows.value.findIndex(row => row.key === current.value)
  active.value = index < 0 ? 0 : index
  if (index >= 0)
    list.value?.scrollTo({ index })
}, { flush: 'post' })

function toggle(key: number) {
  const next = new Set(folded.value)
  if (!next.delete(key))
    next.add(key)
  folded.value = next
  active.value = rows.value.findIndex(row => row.key === key)
}

function keyboard(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented)
    return
  const row = rows.value[active.value]
  if (!row)
    return
  if (event.key === 'Enter' || event.key === ' ') {
    emit('select', row)
  }
  else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    active.value = (active.value + rows.value.length + (event.key === 'ArrowUp' ? -1 : 1)) % rows.value.length
    list.value?.scrollTo({ index: active.value })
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
</script>

<template>
  <div
    tabindex="0" role="tree" :aria-label="t('desktop.files.outline')" :aria-activedescendant="rows[active] && `${id}-${rows[active].key}`"
    class="file-outline-tree px-1 pb-1 outline-none" @keydown="keyboard"
  >
    <div v-if="loading || !rows.length" class="grid place-items-center text-muted h-[36px]">
      <NSpin v-if="loading" :size="14" />
      <span v-else>{{ t('desktop.files.noSymbols') }}</span>
    </div>
    <NVirtualList v-else ref="list" :style="{ height: `min(45vh, ${Math.min(rows.length * 26, 364)}px)` }" :items="rows" :item-size="26">
      <template #default="{ item, index }">
        <div
          :id="`${id}-${item.key}`" role="treeitem" :aria-level="item.depth + 1" :aria-selected="active === index"
          :aria-current="current === item.key ? 'location' : undefined" :aria-expanded="item.branch ? !folded.has(item.key) : undefined"
          class="file-outline__row flex items-center rounded-micro cursor-pointer h-[26px] gap-1 pr-2 hover:bg-hover"
          :style="{ paddingLeft: `${Math.min(8, item.depth) * 14 + 2}px` }" @click="emit('select', item)"
        >
          <button
            v-if="item.branch" type="button" tabindex="-1" :aria-label="item.name"
            class="flex flex-none items-center justify-center w-[18px] p-0 h-full text-muted border-0 bg-transparent cursor-pointer"
            @mousedown.prevent @click.stop="toggle(item.key)"
          >
            <DesktopIcon :component="ChevronRight16Regular" :size="13" :class="{ 'rotate-90': !folded.has(item.key) }" />
          </button>
          <span v-else class="w-[18px] flex-none" />
          <DesktopIcon v-if="item.icon" :component="item.icon" :size="14" class="text-muted flex-none" />
          <span :class="{ 'font-mono': item.kind !== 'heading' }" class="truncate">{{ item.name }}</span>
          <span class="ml-auto text-muted text-[10px] tabular-nums">{{ item.line }}</span>
        </div>
      </template>
    </NVirtualList>
  </div>
</template>

<style scoped lang="scss">
.file-outline__row[aria-current="location"] {
  background: var(--buddy-state-selected);
}

.file-outline-tree:focus-visible .file-outline__row[aria-selected="true"] {
  background: var(--buddy-accent-surface-pressed);
}
</style>
