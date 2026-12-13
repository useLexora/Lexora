<script setup lang="ts">
import type { BuddySummary } from '@buddy-shared/buddies/buddyApi'
import type { GlobalThemeOverrides } from 'naive-ui'
import type { Ref } from 'vue'
import type { TaskTranscriptProjection } from '../transcript/taskTranscriptProjection'
import type { DesktopUiContext } from '@/shared/ui/desktopUiContext'
import { darkTheme, NConfigProvider } from 'naive-ui'
import { computed, provide, shallowReactive, watchEffect } from 'vue'
import { cachedBuddyProfilesKey } from '@/modules/buddies'
import { BuddySelectorButton } from '@/modules/buddies/ui'
import { projectTaskPartners } from '@/modules/tasks/model/executions/executionGroups'
import ContentWindowTitleBar from '@/platform/desktop/ContentWindowTitleBar.vue'
import { provideContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import WorkbenchPaneMenuButton from '@/workbench/browser/WorkbenchPaneMenuButton.vue'
import BuddyChatMessageList from '../transcript/BuddyChatMessageList.vue'
import { chatBuddyIdentitiesKey } from '../transcript/chatBuddyIdentity'
import { useProvideChatContent } from '../transcript/chatContentContext'
import { chatProjectionViewportKey, projectedTranscriptKey } from '../transcript/taskTranscriptProjection'
import DesktopChatPageFrame from './DesktopChatPageFrame.vue'
import DesktopChatWorkspaceHeader from './DesktopChatWorkspaceHeader.vue'
import DesktopTaskEditorFrame from './DesktopTaskEditorFrame.vue'
import DesktopTaskStatusButton from './DesktopTaskStatusButton.vue'

const props = defineProps<{
  title: string
  host: HTMLElement
  ownerDocument: Readonly<Ref<Document>>
  ui: DesktopUiContext
  themeOverrides: GlobalThemeOverrides
  profiles: ReadonlyMap<string, BuddySummary>
  transcript?: TaskTranscriptProjection | null
}>()
useProvideDesktopUi(props.ui)
provide(cachedBuddyProfilesKey, props.profiles)
provideContentWindowScope({ ownerDocument: props.ownerDocument })
const transcript = props.transcript && shallowReactive({ ...props.transcript })
if (transcript) {
  provide(projectedTranscriptKey, transcript)
  const current = transcript.current
  if (current) {
    watchEffect(() => {
      const facts = current()
      if (facts)
        Object.assign(transcript, facts)
    })
  }
}
provide(chatBuddyIdentitiesKey, computed(() => transcript?.buddies ?? new Map()))
provide(chatProjectionViewportKey, props.host)
const partnerCount = computed(() => transcript?.groups ? projectTaskPartners(transcript.groups).activeCount : 0)
useProvideChatContent({
  presentationOnly: true,
  createImageResolver: (conversationId, branchId) => (src) => {
    const local = props.transcript?.images?.get(JSON.stringify([conversationId, branchId, src]))
    return local ? { kind: 'local', src: local } : { kind: 'unavailable' }
  },
  canPreviewFile: () => false,
  previewFile: () => {},
  openWebLink: () => {},
  writeClipboardText: async () => {},
})
</script>

<template>
  <NConfigProvider abstract :theme="ui.isDark.value ? darkTheme : null" :theme-overrides="themeOverrides">
    <div class="buddy-app flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-canvas text-fg" :class="{ 'is-dark': ui.isDark.value }" inert aria-hidden="true">
      <ContentWindowTitleBar />
      <DesktopTaskEditorFrame>
        <DesktopChatWorkspaceHeader :title="title" :language="ui.language.value">
          <template #leadingActions>
            <BuddySelectorButton :count="partnerCount" />
            <DesktopTaskStatusButton />
          </template>
          <template #actions>
            <WorkbenchPaneMenuButton />
          </template>
        </DesktopChatWorkspaceHeader>
        <DesktopChatPageFrame data-view-mode="chat">
          <template #content>
            <BuddyChatMessageList v-if="transcript" class="desktop-chat-page__messages" v-bind="transcript.list" />
          </template>
        </DesktopChatPageFrame>
      </DesktopTaskEditorFrame>
    </div>
  </NConfigProvider>
</template>
