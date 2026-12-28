<script setup lang="ts">
import type { DesktopCommandId } from '@buddy-electron/shared/desktopCommands'
import type { DesktopShellBindings } from './desktopShellBindings'
import { Alert20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { NBadge, NButton, NPopover, NTooltip, useMessage } from 'naive-ui'
import { computed, nextTick, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopNotificationCenter } from '@/modules/notifications/ui'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopAccountAvatar from '@/shared/ui/profile/DesktopAccountAvatar.vue'
import DesktopAccountMenu from './DesktopAccountMenu.vue'

type NavigationPanel = 'account' | 'plugins' | 'notifications'

const props = withDefaults(defineProps<{
  bindings: DesktopShellBindings
  presentation: 'full' | 'compact' | 'immersive'
  visible?: boolean
}>(), { visible: true })
const emit = defineEmits<{ openProfile: [] }>()
defineSlots<{
  default?: (props: { openPanel: NavigationPanel | null, setPanel: (panel: NavigationPanel, show: boolean) => void, closePanel: () => void }) => unknown
}>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const openPanel = shallowRef<NavigationPanel | null>(null)
const message = useMessage()
const profile = computed(() => props.bindings.userProfile.value)
const iconOnly = computed(() => props.presentation !== 'full')
const controlOrder = computed(() => props.presentation === 'compact'
  ? ['notifications', 'account'] as const
  : ['account', 'notifications'] as const)
const popoverThemeOverrides = { padding: '0' } as const
const accountTheme = {
  ...popoverThemeOverrides,
  borderRadius: 'var(--buddy-menu-radius)',
  boxShadow: '0 0 0 1px var(--buddy-border-subtle), var(--buddy-shadow-raised)',
}
let panelTrigger: HTMLElement | null = null

function setPanel(panel: NavigationPanel, show: boolean) {
  if (show) {
    panelTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    openPanel.value = panel
    if (panel === 'notifications')
      void props.bindings.notifications.load()
  }
  else if (openPanel.value === panel) {
    openPanel.value = null
  }
}
function closePanel() {
  openPanel.value = null
}
function openProfile() {
  closePanel()
  emit('openProfile')
}
async function executeCommand(id: DesktopCommandId) {
  closePanel()
  try {
    await props.bindings.workbench.controller.commands.execute(id, { source: 'menu' })
  }
  catch {
    message.error(t('desktop.command.failed'))
  }
}
watch([() => props.visible, () => props.bindings.pages.current.value], closePanel)
useEventListener(window, 'keydown', (event) => {
  if (event.key !== 'Escape' || !openPanel.value)
    return
  event.stopPropagation()
  closePanel()
  void nextTick(() => {
    if (panelTrigger?.isConnected && props.visible)
      panelTrigger.focus()
  })
}, { capture: true })
</script>

<template>
  <div class="desktop-navigation-controls flex flex-none items-center" :class="presentation === 'compact' ? 'flex-col gap-1 py-2' : presentation === 'immersive' ? 'is-immersive min-h-12 gap-0 px-1' : 'min-h-12 gap-1 px-2'">
    <template v-for="control in controlOrder" :key="control">
      <NPopover
        v-if="control === 'account'" :show="openPanel === 'account'" trigger="click" placement="top-start" :show-arrow="false"
        to=".buddy-app" :theme-overrides="accountTheme" @update:show="setPanel('account', $event)"
      >
        <template #trigger>
          <NTooltip class="pointer-events-none" :disabled="!iconOnly || openPanel === 'account'" :placement="presentation === 'compact' ? 'right' : 'top'">
            <template #trigger>
              <button
                class="desktop-app-sidebar__profile flex min-w-0 items-center border-0 rounded-icon cursor-pointer ui-focus-ring transition-state-colors hover:bg-hover"
                :class="[iconOnly ? [presentation === 'immersive' ? 'size-7' : 'size-8', 'flex-none justify-center p-0'] : 'min-h-8 flex-1 gap-2 py-[2px] px-1 text-left', openPanel === 'account' ? 'bg-hover' : 'bg-transparent']"
                type="button"
                :aria-label="iconOnly ? profile.userName : undefined"
                :aria-expanded="openPanel === 'account'"
              >
                <DesktopAccountAvatar size="compact" :avatar-url="profile.avatarUrl" :name="profile.userName" :initials="profile.initials" />
                <strong v-if="!iconOnly" class="truncate text-app-sidebar-fg text-sidebar-account [font-weight:var(--buddy-sidebar-account-font-weight)]">{{ profile.userName }}</strong>
              </button>
            </template>
            {{ profile.userName }}
          </NTooltip>
        </template>
        <DesktopAccountMenu v-if="openPanel === 'account'" :profile="profile" :version="bindings.appInfo.value?.version" @open-profile="openProfile" @command="executeCommand" />
      </NPopover>
      <NPopover
        v-else
        class="desktop-notification-popover" content-class="desktop-notification-popover__content" content-style="padding: 0"
        :show="openPanel === 'notifications'" trigger="click" placement="top-end" to=".buddy-app" :theme-overrides="popoverThemeOverrides" :width="320"
        @update:show="setPanel('notifications', $event)"
      >
        <template #trigger>
          <NTooltip class="pointer-events-none" :disabled="openPanel === 'notifications'" :placement="presentation === 'compact' ? 'right' : 'top'">
            <template #trigger>
              <NBadge
                class="desktop-app-sidebar__notification-badge"
                :class="{ 'is-attention': bindings.notifications.unseenCount.value > 0 && openPanel !== 'notifications' }"
                :show="bindings.notifications.unseenCount.value > 0"
                :value="bindings.notifications.unseenCount.value"
                :max="99"
                :offset="[-3, 3]"
                type="info"
              >
                <NButton
                  class="buddy-icon-button desktop-app-sidebar__notification-trigger"
                  :class="{
                    'is-open': openPanel === 'notifications',
                    'is-attention': bindings.notifications.unseenCount.value > 0 && openPanel !== 'notifications',
                  }"
                  quaternary
                  :aria-label="t('desktop.notifications.open')"
                  :aria-expanded="openPanel === 'notifications'"
                >
                  <template #icon>
                    <DesktopIcon :component="Alert20Regular" />
                  </template>
                </NButton>
              </NBadge>
            </template>
            {{ t('desktop.notifications.open') }}
          </NTooltip>
        </template>
        <DesktopNotificationCenter
          v-if="openPanel === 'notifications'" :items="bindings.notifications.items.value" :language="language"
          :loading="bindings.notifications.isLoading.value" :unseen-count="bindings.notifications.unseenCount.value"
          @mark-all-seen="bindings.notifications.markAllSeen"
          @open="notification => { closePanel(); bindings.navigation.openNotification(notification) }"
        />
      </NPopover>
      <slot v-if="control === 'account'" :open-panel="openPanel" :set-panel="setPanel" :close-panel="closePanel" />
    </template>
  </div>
</template>

<style scoped lang="scss">
.desktop-navigation-controls {
  :deep(.desktop-app-sidebar__notification-trigger.n-button) {
    width: 32px;
    min-width: 32px;
    height: 32px;
    border: 0;
    background: transparent;
    color: var(--buddy-text-primary);
  }

  :deep(.desktop-app-sidebar__notification-trigger.is-open) {
    background: var(--buddy-accent-surface-subtle);
    color: var(--buddy-nav-foreground);
  }

  :deep(.desktop-app-sidebar__notification-trigger.is-attention) {
    animation: desktop-notification-icon-attention 1.4s ease-in-out infinite;
  }

  :deep(.desktop-app-sidebar__notification-badge.is-attention .n-badge-sup) {
    animation: desktop-notification-badge-attention 1.4s ease-in-out infinite;
  }

  &.is-immersive :deep(.desktop-app-sidebar__notification-trigger.n-button) {
    width: 28px;
    min-width: 28px;
    height: 28px;
  }

  :deep(.n-badge-sup) {
    min-width: 18px;
    padding: 0 5px;
    font-size: 11px;
    font-weight: 500;
  }
}

@keyframes desktop-notification-icon-attention {
  0%,
  100% {
    color: var(--buddy-text-primary);
  }

  50% {
    color: var(--buddy-accent);
  }
}

@keyframes desktop-notification-badge-attention {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }

  50% {
    transform: scale(1.12);
    opacity: 0.88;
  }
}

:global(.desktop-notification-popover.n-popover) {
  border: 1px solid var(--buddy-border-subtle);
  border-radius: 8px;
  box-shadow: var(--buddy-shadow-raised);
}

:global(.desktop-notification-popover__content.n-popover__content) {
  overflow: hidden;
  border-radius: 7px;
  padding: 0;
}
</style>
