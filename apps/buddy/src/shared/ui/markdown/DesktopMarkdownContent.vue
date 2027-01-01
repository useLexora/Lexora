<script setup lang="ts">
import type { FileLinkMenuProvider, WebLinkOpenMode } from './fileLinkMenu'
import type { MarkdownImageReference, MarkdownImageResolver, MarkdownRemoteImagePolicy } from './markdownImage'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, provide } from 'vue'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { desktopThemeSnapshot } from '@/theme/desktopThemeState'
import { markdownThemeVariables } from '@/theme/markdownTheme'
import ChatMarkdownBody from './ChatMarkdownBody.vue'
import DesktopLinkScope from './DesktopLinkScope.vue'
import { markdownImageContextKey } from './markdownImage'
import { markdownCustomId } from './markdownRenderers'

const props = withDefaults(defineProps<{
  content: string
  openWebLink?: (url: string, mode?: WebLinkOpenMode) => void
  fileLinkMenu?: FileLinkMenuProvider
  webLinkMenu?: FileLinkMenuProvider
  onLinkError?: (error: unknown) => void
  allowImages?: boolean
  assistantImageLayout?: boolean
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
</script>

<template>
  <DesktopLinkScope
    class="buddy-chat-markdown-host w-full min-w-0"
    :identity="content"
    :open-web-link="openWebLink"
    :file-link-menu="fileLinkMenu"
    :web-link-menu="webLinkMenu"
    :on-link-error="onLinkError"
    @open-link="emit('openLink', $event)"
  >
    <ChatMarkdownBody
      :theme-variables="themeVariables"
      :content="content"
      :custom-id="markdownCustomId"
      :allow-images="allowImages"
      :assistant-image-layout="assistantImageLayout"
      :remote-images="remoteImages"
      :code-overflow="codeOverflow"
      :final="final"
      :is-dark="isDark"
      :write-clipboard-text="writeClipboardText"
    />
  </DesktopLinkScope>
</template>
