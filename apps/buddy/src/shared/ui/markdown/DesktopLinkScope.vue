<script setup lang="ts">
import type { DropdownOption } from 'naive-ui'
import type { FileLinkMenuAction, FileLinkMenuProvider, WebLinkOpenMode } from './fileLinkMenu'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { NDropdown } from 'naive-ui'
import { computed, ErrorCodes, getCurrentInstance, h, handleError, onBeforeUnmount, watch } from 'vue'
import { useContentWindowPopup } from '@/platform/desktop/useContentWindowPopup'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { isWebLinkUrl } from './fileLinkMenu'
import { linkAnchor, useDesktopLinkOverlay } from './useDesktopLinkOverlay'

const props = defineProps<{
  identity?: unknown
  openWebLink?: (url: string, mode?: WebLinkOpenMode) => void
  fileLinkMenu?: FileLinkMenuProvider
  webLinkMenu?: FileLinkMenuProvider
  onLinkError?: (error: unknown) => void
}>()

const emit = defineEmits<{
  openLink: [href: string]
}>()

const { ownerDocument, ownerWindow } = useContentWindowScope()
const { menu, preview, showPreview, hidePreview, dismiss } = useDesktopLinkOverlay(ownerDocument)
const { overlayTarget, marker } = useContentWindowPopup(computed(() => !!menu.value), dismiss)
const instance = getCurrentInstance()
let menuGeneration = 0

function invalidate() {
  menuGeneration++
  dismiss()
}

watch([() => props.identity, () => props.fileLinkMenu, () => props.webLinkMenu, ownerDocument, overlayTarget], invalidate, { flush: 'sync' })
onBeforeUnmount(invalidate)

function dropdownOptions(actions: readonly FileLinkMenuAction[]): DropdownOption[] {
  const options: DropdownOption[] = []
  for (const action of actions) {
    if (action.type === 'divider') {
      options.push({ key: action.key, type: 'divider' })
      continue
    }
    options.push({
      key: action.key,
      label: action.shortcut
        ? () => h('span', { class: 'flex w-full items-center justify-between gap-4' }, [
            h('span', action.label),
            h('kbd', { class: 'text-muted font-[inherit] text-[0.72rem]' }, action.shortcut),
          ])
        : action.label,
      disabled: action.disabled,
      children: action.children?.length ? dropdownOptions(action.children) : undefined,
    })
  }
  return options
}

const menuOptions = computed(() => dropdownOptions(menu.value?.actions ?? []))

async function openLinkMenu(event: MouseEvent | KeyboardEvent) {
  if (event.defaultPrevented)
    return
  const anchor = linkAnchor(event)
  const href = anchor?.getAttribute('href')?.trim()
  if (!anchor || !href)
    return

  const provider = isWebLinkUrl(href) ? props.webLinkMenu : localFileLinkPath(href) !== null ? props.fileLinkMenu : undefined
  if (!provider)
    return

  event.preventDefault()
  event.stopPropagation()
  menuGeneration++
  const host = event.currentTarget as HTMLElement
  const position = 'key' in event ? anchor.getBoundingClientRect() : { left: event.clientX, bottom: event.clientY }
  const request = { x: position.left, y: position.bottom, actions: [] }
  menu.value = request
  try {
    const actions = await provider(href)
    if (menu.value !== request)
      return
    if (!anchor.isConnected || !host.contains(anchor) || !actions.length) {
      dismiss()
      return
    }
    menu.value = { ...request, actions }
  }
  catch {
    if (menu.value === request)
      dismiss()
  }
}

function findMenuAction(actions: readonly FileLinkMenuAction[], key: string | number): FileLinkMenuAction | undefined {
  for (const action of actions) {
    if (action.disabled || action.type === 'divider')
      continue
    if (action.children?.length) {
      const child = findMenuAction(action.children, key)
      if (child)
        return child
    }
    else if (action.key === key) {
      return action
    }
  }
}

function selectAction(key: string | number) {
  const action = findMenuAction(menu.value?.actions ?? [], key)
  if (!action?.run)
    return
  dismiss()
  const generation = menuGeneration
  void Promise.resolve().then(() => action.run?.()).catch((error: unknown) => {
    if (generation !== menuGeneration)
      return
    if (props.onLinkError) {
      try {
        props.onLinkError(error)
      }
      catch (callbackError) {
        handleError(callbackError, instance, ErrorCodes.COMPONENT_EVENT_HANDLER, false)
      }
    }
    else {
      handleError(error, instance, ErrorCodes.COMPONENT_EVENT_HANDLER, false)
    }
  })
}

function resolveWebLinkClickMode(event: MouseEvent | KeyboardEvent): WebLinkOpenMode {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey)
    return 'in-app-new-tab'
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey)
    return 'system'
  return 'default'
}

function handleLinkClick(event: MouseEvent) {
  if (event.defaultPrevented)
    return
  const anchor = linkAnchor(event)
  if (!anchor)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  dismiss()
  const href = anchor.getAttribute('href')?.trim()
  if (!href)
    return
  if (!isWebLinkUrl(href)) {
    emit('openLink', href)
    return
  }
  if (props.openWebLink)
    props.openWebLink(href, resolveWebLinkClickMode(event))
  else
    ownerWindow.value.open(href, '_blank', 'noopener,noreferrer')
}

function openWebLinkWithMode(event: MouseEvent | KeyboardEvent, mode: WebLinkOpenMode) {
  const href = linkAnchor(event)?.getAttribute('href')?.trim()
  if (!href || !isWebLinkUrl(href) || !props.openWebLink)
    return
  event.preventDefault()
  if ('key' in event)
    event.stopPropagation()
  else
    event.stopImmediatePropagation()
  dismiss()
  props.openWebLink(href, mode)
}

function handleLinkKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing)
    return
  if (!event.altKey && !event.ctrlKey && !event.metaKey
    && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    return openLinkMenu(event)
  }
  if (event.key === 'Enter') {
    const mode = resolveWebLinkClickMode(event)
    if (mode !== 'default')
      openWebLinkWithMode(event, mode)
  }
}

function handleLinkAuxClick(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 1 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return
  openWebLinkWithMode(event, 'in-app-new-tab')
}
</script>

<template>
  <div
    @click="handleLinkClick"
    @auxclick="handleLinkAuxClick"
    @contextmenu="openLinkMenu"
    @keydown="handleLinkKeydown"
    @mouseover="showPreview"
    @mouseout="hidePreview"
    @focusin="showPreview"
    @focusout="hidePreview"
  >
    <slot />
    <NDropdown
      v-if="menu && menuOptions.length"
      class="buddy-spaced-submenus"
      :show="true"
      :x="menu.x"
      :y="menu.y"
      :options="menuOptions"
      :to="overlayTarget ?? ownerDocument.body"
      :menu-props="() => ({ ...marker, role: 'menu' })"
      :node-props="option => option.type === 'divider' ? {} : { 'role': 'menuitem', 'aria-disabled': option.disabled ? 'true' : 'false' }"
      trigger="manual"
      placement="bottom-start"
      @select="selectAction"
      @clickoutside="dismiss"
      @update:show="show => { if (!show) dismiss() }"
    />
    <Teleport v-if="preview" :to="overlayTarget ?? ownerDocument.body">
      <div
        data-link-preview dir="ltr"
        class="pointer-events-none fixed bottom-1.5 left-1.5 z-50 box-border flex max-w-[min(42rem,90vw)] select-none rounded-micro border border-solid border-border bg-raised px-2 py-1 font-sans text-[length:var(--buddy-chat-caption-font-size)] leading-[var(--buddy-chat-caption-line-height)] shadow-soft"
      >
        <span dir="rtl" class="max-w-full shrink-0 truncate text-fg"><bdi dir="ltr">{{ preview.origin }}</bdi></span>
        <span class="min-w-0 truncate text-muted">{{ preview.path }}</span>
      </div>
    </Teleport>
  </div>
</template>
