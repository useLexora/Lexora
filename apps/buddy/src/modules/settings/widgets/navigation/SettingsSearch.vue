<script setup lang="ts">
import type { SettingsModuleNode } from '../../model/settingsRegistry'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss16Regular, Search16Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { searchSettings } from '../../model/settingsSearch'
import { useSettingsSearchNavigation } from '../../state/useSettingsSearchNavigation'

const props = defineProps<{ language: BuddyLocale, modules: readonly SettingsModuleNode[] }>()
const { t } = useBuddyI18n(() => props.language)
const navigate = useSettingsSearchNavigation()
const open = ref(false)
const trigger = ref<HTMLButtonElement>()
const input = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const listId = useId()
const query = ref('')
const composing = ref(false)
const trimmed = computed(() => query.value.trim())
const results = computed(() => trimmed.value ? searchSettings(props.modules, props.language, trimmed.value) : [])
const active = ref(0)
const mac = /mac/i.test(navigator.platform || navigator.userAgent)
const searchLabel = computed(() => t('desktop.settings.search.placeholder'))
const searchTooltip = computed(() => `${searchLabel.value} (${mac ? '⌘F' : 'Ctrl+F'})`)
const highlight = computed(() => {
  const words = trimmed.value.split(/\s+/).sort((a, b) => b.length - a.length)
  return new RegExp(`(${words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'iu')
})

watch(results, () => {
  active.value = 0
  if (list.value)
    list.value.scrollTop = 0
})

async function openSearch() {
  open.value = true
  await nextTick()
  input.value?.focus()
}

async function closeSearch() {
  composing.value = false
  open.value = false
  query.value = ''
  await nextTick()
  trigger.value?.focus()
  trigger.value?.closest('nav')?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' })
}

function onBlur(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).closest('header')?.contains(event.relatedTarget))
    return
  if (composing.value || trimmed.value)
    return
  open.value = false
  query.value = ''
}

function clear() {
  query.value = ''
  input.value?.focus()
  nextTick(() => input.value?.closest('nav')?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' }))
}

function choose(index: number) {
  const result = results.value[index]
  if (result) {
    active.value = index
    navigate(result)
  }
}

async function onKey(event: KeyboardEvent) {
  if (composing.value || event.isComposing || event.keyCode === 229)
    return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    await closeSearch()
    return
  }
  if (!results.value.length || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key))
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Enter') {
    choose(active.value)
    return
  }
  const count = results.value.length
  active.value = (active.value + (event.key === 'ArrowDown' ? 1 : -1) + count) % count
  await nextTick()
  list.value?.children[active.value]?.scrollIntoView?.({ block: 'nearest' })
}

useEventListener(window, 'keydown', async (event: KeyboardEvent) => {
  if (event.defaultPrevented || composing.value || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f')
    return
  if (!(mac ? event.metaKey : event.ctrlKey) || (!trigger.value?.isConnected && !input.value?.isConnected) || document.querySelector('dialog[open], [aria-modal="true"]'))
    return
  event.preventDefault()
  await openSearch()
  input.value?.select()
})
</script>

<template>
  <header class="desktop-settings-sidebar__header settings-search-header" data-theme-surface="header">
    <div v-if="open" class="settings-search-bar settings-search-fade" @focusout="onBlur">
      <DesktopIcon :component="Search16Regular" :size="16" />
      <input
        ref="input" v-model="query" role="combobox" autocomplete="off" :spellcheck="false"
        :aria-label="searchLabel" :placeholder="searchLabel"
        aria-autocomplete="list" :aria-expanded="!!trimmed" :aria-controls="trimmed ? listId : undefined"
        :aria-activedescendant="results.length ? `${listId}-${active}` : undefined"
        @keydown="onKey"
        @compositionstart="composing = true" @compositionend="composing = false"
      >
      <button
        type="button" class="settings-search-icon-button settings-search-close"
        :aria-label="t('desktop.settings.search.close')" :title="t('desktop.settings.search.close')"
        @mousedown.prevent @click="closeSearch"
      >
        <DesktopIcon :component="Dismiss16Regular" :size="16" />
      </button>
    </div>
    <div v-else class="settings-search-bar settings-search-fade">
      <slot name="title" />
      <button
        ref="trigger" type="button" class="settings-search-icon-button settings-search-trigger"
        :aria-label="searchLabel" :title="searchTooltip" :aria-expanded="false"
        @click="openSearch"
      >
        <DesktopIcon :component="Search16Regular" :size="18" />
      </button>
    </div>
  </header>
  <slot v-if="!trimmed" />
  <template v-else>
    <div class="summary" role="status">
      {{ results.length ? t('desktop.settings.search.count', { count: results.length }) : t('desktop.settings.search.empty') }}
    </div>
    <div v-if="!results.length" class="empty">
      {{ t('desktop.settings.search.hint') }}
      <button type="button" @click="clear">
        {{ t('desktop.settings.search.clear') }}
      </button>
    </div>
    <div :id="listId" ref="list" class="matches" role="listbox" :aria-label="searchLabel">
      <div
        v-for="(result, index) in results" :id="`${listId}-${index}`" :key="result.id"
        role="option" :aria-selected="active === index" @mousedown.prevent @click="choose(index)"
      >
        <span>
          <template v-for="(part, i) in result.title.split(highlight)" :key="i">
            <mark v-if="i % 2">{{ part }}</mark><template v-else>{{ part }}</template>
          </template>
        </span>
        <small>{{ result.path }}</small>
      </div>
    </div>
  </template>
</template>

<style scoped>
.settings-search-header {
  display: flex;
  box-sizing: border-box;
  height: var(--buddy-region-header-height);
  flex: none;
  align-items: center;
  padding-left: 0.75rem;
  color: var(--buddy-text-secondary);
  border-bottom: 1px solid var(--buddy-border-subtle);
}
.settings-search-bar {
  display: flex;
  height: 100%;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 8px;
}
.settings-search-fade {
  animation: settings-search-fade-in 140ms ease-out;
}
@keyframes settings-search-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .settings-search-fade { animation: none; }
}
.settings-search-icon-button {
  display: grid;
  width: 28px;
  height: 28px;
  min-height: 28px;
  min-width: 28px;
  flex: none;
  place-items: center;
  margin-right: 12px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--buddy-text-secondary);
  cursor: pointer;
}
.settings-search-trigger {
  margin-left: auto;
}
.settings-search-icon-button:hover {
  background: var(--buddy-nav-hover);
  color: var(--buddy-text-primary);
}
.settings-search-icon-button:focus-visible {
  outline: 2px solid var(--buddy-focus-ring);
  outline-offset: -2px;
}
.settings-search-bar input {
  min-width: 0;
  flex: 1;
  padding: 0 2px;
  border: none;
  outline: none;
  background: transparent;
  box-shadow: none;
  color: var(--buddy-text-primary);
  font-size: var(--buddy-sidebar-item-font-size);
}
input::placeholder, small, .summary {
  color: var(--buddy-text-secondary);
}
small, .summary, .empty {
  font: inherit;
  font-size: var(--buddy-sidebar-section-font-size);
}
.summary { padding: 0.9rem 1.35rem 0.35rem; }
.empty { padding: 0 1.35rem; color: var(--buddy-text-secondary); }
.empty button {
  display: inline-flex;
  margin-top: 0.5rem;
  padding: 0.25rem 0.5rem;
  border: none;
  border-radius: 0.3rem;
  background: transparent;
  color: var(--buddy-text-primary);
  cursor: pointer;
}
.empty button:hover { background: var(--buddy-nav-hover); }
.matches {
  overflow-y: auto;
  flex: 1;
  padding: 0 0.7rem 0.75rem;
}
[role='option'] {
  display: grid;
  gap: 0.12rem;
  padding: 0.45rem 0.65rem;
  border-radius: 0.45rem;
  cursor: pointer;
  overflow-wrap: anywhere;
  color: var(--buddy-text-primary);
  font-size: var(--buddy-sidebar-item-font-size);
  line-height: 1.45;
}
[role='option']:hover { background: var(--buddy-nav-hover); }
[aria-selected='true'] {
  background: var(--buddy-nav-selected);
  color: var(--buddy-nav-foreground);
}
mark { background: var(--buddy-accent-surface-subtle); color: inherit; font-weight: 650; }
</style>
