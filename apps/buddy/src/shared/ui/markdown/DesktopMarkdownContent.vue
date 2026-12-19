<script setup lang="ts">
import type { DropdownOption } from 'naive-ui'
import type { FileLinkMenuAction, FileLinkMenuProvider, WebLinkOpenMode } from './fileLinkMenu'
import type { MarkdownImageReference, MarkdownImageResolver, MarkdownRemoteImagePolicy } from './markdownImage'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { useEventListener } from '@vueuse/core'
import { NDropdown } from 'naive-ui'
import { computed, ErrorCodes, getCurrentInstance, h, handleError, onBeforeUnmount, provide, shallowRef, useTemplateRef, watch } from 'vue'
import { useContentWindowPopup } from '@/platform/desktop/useContentWindowPopup'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { desktopThemeSnapshot } from '@/theme/desktopThemeState'
import { markdownThemeVariables } from '@/theme/markdownTheme'
import ChatMarkdownBody from './ChatMarkdownBody.vue'
import { isWebLinkUrl } from './fileLinkMenu'
import { markdownImageContextKey } from './markdownImage'
import { markdownCustomId } from './markdownRenderers'

const props = withDefaults(defineProps<{
  content: string
  openWebLink?: (url: string, mode?: WebLinkOpenMode) => void
  fileLinkMenu?: FileLinkMenuProvider
  webLinkMenu?: FileLinkMenuProvider
  onLinkError?: (error: unknown) => void
  allowImages?: boolean
  remoteImages?: MarkdownRemoteImagePolicy
  resolveImage?: MarkdownImageResolver
  imageReference?: MarkdownImageReference
  codeOverflow?: 'wrap' | 'scroll'
  final?: boolean
  language: BuddyLocale
  writeClipboardText: (text: string) => Promise<void>
}>(), {
  allowImages: true,
  remoteImages: 'block',
  final: true,
})

const emit = defineEmits<{
  openLink: [href: string]
}>()

const { isDark } = useDesktopUi()
provide(markdownImageContextKey, {
  resolve: computed(() => props.resolveImage),
  reference: computed(() => props.imageReference),
  remoteImages: computed(() => props.remoteImages),
  language: computed(() => props.language),
})
const themeVariables = computed(() => markdownThemeVariables(desktopThemeSnapshot.value.active.colors))
interface FileLinkMenu {
  x: number
  y: number
  actions: readonly FileLinkMenuAction[]
}

const host = useTemplateRef('host')
const { ownerDocument } = useContentWindowScope()
const instance = getCurrentInstance()
const fileMenu = shallowRef<FileLinkMenu | null>(null)
const { overlayTarget, marker } = useContentWindowPopup(computed(() => !!fileMenu.value), closeFileMenu)
let menuGeneration = 0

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

const menuOptions = computed(() => dropdownOptions(fileMenu.value?.actions ?? []))

function closeFileMenu() {
  if (!fileMenu.value)
    return
  menuGeneration++
  fileMenu.value = null
}

function invalidateFileMenu() {
  menuGeneration++
  fileMenu.value = null
}

watch([() => props.content, () => props.fileLinkMenu, () => props.webLinkMenu], invalidateFileMenu, { flush: 'sync' })
onBeforeUnmount(invalidateFileMenu)

useEventListener(ownerDocument, 'pointerdown', () => {
  if (fileMenu.value && !fileMenu.value.actions.length)
    closeFileMenu()
})
useEventListener(ownerDocument, 'contextmenu', closeFileMenu, { capture: true })
useEventListener(ownerDocument, 'keydown', (event: KeyboardEvent) => {
  if (fileMenu.value && (event.key === 'Escape' || event.key === 'Tab'
    || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    if (event.key === 'Escape')
      event.preventDefault()
    closeFileMenu()
  }
}, { capture: true })

async function openLinkMenu(event: MouseEvent | KeyboardEvent) {
  if (event.defaultPrevented)
    return
  const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]')
  const href = anchor?.getAttribute('href')?.trim()
  if (!anchor || !host.value?.contains(anchor) || !href)
    return

  const provider = localFileLinkPath(href) !== null
    ? props.fileLinkMenu
    : isWebLinkUrl(href)
      ? props.webLinkMenu
      : undefined
  if (!provider)
    return

  event.preventDefault()
  event.stopPropagation()
  menuGeneration++
  const rect = anchor.getBoundingClientRect()
  const keyboard = 'key' in event
  const request: FileLinkMenu = {
    x: keyboard ? rect.left : event.clientX,
    y: keyboard ? rect.bottom : event.clientY,
    actions: [],
  }
  fileMenu.value = request
  try {
    const actions = await provider(href)
    if (fileMenu.value !== request)
      return
    if (!anchor.isConnected || !actions.length) {
      closeFileMenu()
      return
    }
    fileMenu.value = { ...request, actions }
  }
  catch {
    if (fileMenu.value === request)
      closeFileMenu()
  }
}

function resolveWebLinkClickMode(event: MouseEvent | KeyboardEvent): WebLinkOpenMode {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey)
    return 'in-app-new-tab'
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey)
    return 'system'
  return 'default'
}

function handleLinkKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing)
    return
  if (!event.altKey && !event.ctrlKey && !event.metaKey
    && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    return openLinkMenu(event)
  }
  if (event.key === 'Enter' && ((event.ctrlKey || event.metaKey) || event.altKey) && !event.shiftKey) {
    const mode = resolveWebLinkClickMode(event)
    if (mode === 'default')
      return
    const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]')
    const href = anchor?.getAttribute('href')?.trim()
    if (!anchor || !host.value?.contains(anchor) || !href || !isWebLinkUrl(href) || !props.openWebLink)
      return
    event.preventDefault()
    event.stopPropagation()
    props.openWebLink(href, mode)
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

function selectFileAction(key: string | number) {
  const action = findMenuAction(fileMenu.value?.actions ?? [], key)
  if (!action?.run)
    return
  closeFileMenu()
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

function handleLinkClick(event: MouseEvent) {
  if (event.defaultPrevented)
    return

  const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a')
  if (!anchor)
    return

  event.preventDefault()
  event.stopImmediatePropagation()

  const href = anchor.getAttribute('href')?.trim()
  if (!href)
    return

  if (isWebLinkUrl(href)) {
    if (props.openWebLink)
      props.openWebLink(href, resolveWebLinkClickMode(event))
    else
      window.open(href, '_blank', 'noopener,noreferrer')
    return
  }

  emit('openLink', href)
}

function handleLinkAuxClick(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 1)
    return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return
  const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]')
  const href = anchor?.getAttribute('href')?.trim()
  if (!anchor || !host.value?.contains(anchor) || !href || !isWebLinkUrl(href) || !props.openWebLink)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  props.openWebLink(href, 'in-app-new-tab')
}
</script>

<template>
  <div
    ref="host"
    class="buddy-chat-markdown-host w-full min-w-0"
    @click="handleLinkClick"
    @auxclick="handleLinkAuxClick"
    @contextmenu="openLinkMenu"
    @keydown="handleLinkKeydown"
  >
    <ChatMarkdownBody
      :theme-variables="themeVariables"
      :content="content"
      :custom-id="markdownCustomId"
      :allow-images="allowImages"
      :remote-images="remoteImages"
      :code-overflow="codeOverflow"
      :final="final"
      :is-dark="isDark"
      :write-clipboard-text="writeClipboardText"
    />
    <NDropdown
      v-if="fileMenu && menuOptions.length"
      class="buddy-spaced-submenus"
      :show="true"
      :x="fileMenu.x"
      :y="fileMenu.y"
      :options="menuOptions"
      :to="overlayTarget"
      :menu-props="() => ({ ...marker, role: 'menu' })"
      :node-props="option => option.type === 'divider' ? {} : { 'role': 'menuitem', 'aria-disabled': option.disabled ? 'true' : 'false' }"
      trigger="manual"
      placement="bottom-start"
      @select="selectFileAction"
      @clickoutside="closeFileMenu"
      @update:show="show => { if (!show) closeFileMenu() }"
    />
  </div>
</template>
