<script setup lang="ts">
import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { DeviceTerminalWindows } from './useDeviceTerminalWindows'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Desktop16Regular, WindowConsole20Regular } from '@vicons/fluent'
import { DesktopTerminalSurface } from '@/modules/tasks/ui'
import ContentWindowScope from '@/platform/desktop/ContentWindowScope.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'
import SshSessionDialog from '@/shared/ui/ssh/SshSessionDialog.vue'

defineProps<{
  windows: DeviceTerminalWindows
  api: DesktopTerminalApi
  language: BuddyLocale
}>()

const kindIcons = {
  local: Desktop16Regular,
  ssh: SshHostIcon,
  wsl: WindowConsole20Regular,
} as const
</script>

<template>
  <Teleport v-for="item in windows.sessions.value" :key="item.windowId" :to="item.entry.root">
    <ContentWindowScope :entry="item.entry">
      <template #title>
        <div class="flex min-w-0 items-center gap-1.5 text-xs text-muted" data-testid="device-terminal-title">
          <DesktopIcon :component="kindIcons[item.target.kind]" :size="14" class="shrink-0" aria-hidden="true" />
          <span class="truncate font-550 text-fg">{{ item.title }}</span>
          <span v-if="item.cwd" class="truncate text-muted">· {{ item.cwd }}</span>
        </div>
      </template>
      <DesktopTerminalSurface
        :key="item.sessionId"
        :session-id="item.sessionId"
        :focus-new="true"
        :api="api"
        :language="language"
        :restarting="item.restarting"
        @restart="windows.restart(item.windowId)"
      />
      <SshSessionDialog
        v-if="item.requestPassword && item.target.kind === 'ssh'"
        :key="item.target.alias"
        :alias="item.target.alias"
        :name="item.title"
        :language="language"
        @close="windows.dismissPassword(item.windowId)"
        @connected="windows.restart(item.windowId)"
      />
    </ContentWindowScope>
  </Teleport>
</template>
