<script setup lang="ts">
import type { DropdownOption } from 'naive-ui'
import type { ResourceSelectionQuote } from './useResourceSelectionQuote'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NDropdown } from 'naive-ui'
import { computed, h, nextTick, onBeforeUnmount, useId, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useContentWindowPopup } from '@/platform/desktop/useContentWindowPopup'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'

const props = defineProps<{ selection: ResourceSelectionQuote, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { ownerDocument } = useContentWindowScope()
const { overlayTarget, marker } = useContentWindowPopup(computed(() => props.selection.pending.value !== null), () => props.selection.close(), undefined, true)
const menuDocument = computed(() => overlayTarget.value?.ownerDocument ?? ownerDocument.value)
const menuId = useId()
let returnFocus: HTMLElement | null = null
function restoreFocus() {
  if (menuDocument.value.getElementById(menuId)?.contains(menuDocument.value.activeElement) && returnFocus?.isConnected)
    returnFocus.focus({ preventScroll: true })
  returnFocus = null
}
watch(() => props.selection.pending.value, async (request) => {
  if (!request) {
    restoreFocus()
    return
  }
  const active = ownerDocument.value.activeElement as HTMLElement | null
  if (active?.focus && active.id !== menuId)
    returnFocus = active
  await nextTick()
  if (props.selection.pending.value === request)
    menuDocument.value.getElementById(menuId)?.focus({ preventScroll: true })
}, { flush: 'post' })
onBeforeUnmount(restoreFocus)
function renderLabel(option: DropdownOption) {
  const label = String(option.label ?? '')
  return h('span', { class: 'resource-selection-menu-option flex w-full min-w-0 items-center gap-5' }, [
    h('span', { class: 'resource-selection-menu-option__label min-w-0 flex-1 truncate' }, label),
  ])
}
function menuProps(option?: DropdownOption) {
  return {
    ...marker,
    'id': option ? undefined : menuId,
    'tabindex': -1,
    'class': 'buddy-selection-menu resource-selection-menu',
    'role': 'menu',
    'aria-label': t('desktop.chat.quoteChooseTarget'),
    'style': 'width: var(--buddy-menu-width, 12.5rem); max-width: min(var(--buddy-menu-max-width, 17.5rem), calc(100vw - 16px));',
  }
}
</script>

<template>
  <NDropdown
    v-bind="selection.dropdown.value" :to="overlayTarget" placement="bottom-start"
    size="small" :menu-props="menuProps" :render-label="renderLabel"
    :node-props="option => ({ 'role': 'menuitem', 'aria-label': String(option.label ?? '') })"
    @select="selection.select" @clickoutside="event => event.button !== 2 && selection.close()"
  />
</template>
