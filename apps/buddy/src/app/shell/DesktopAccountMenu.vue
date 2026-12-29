<script setup lang="ts">
import type { DesktopCommandId } from '@buddy-electron/shared/desktopCommands'
import type { DropdownOption } from 'naive-ui'
import type { ResolvedUserProfile } from '@/shared/ui/profile/userProfile'
import { ArrowSync20Regular, BookOpen20Regular, Chat20Regular, ChevronRight16Regular, Code20Regular, Desktop20Regular, Folder20Regular, QuestionCircle20Regular, WeatherMoon20Regular, WeatherSunny20Regular } from '@vicons/fluent'
import { NDropdown, NTooltip } from 'naive-ui'
import { computed, h, onMounted, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ProfileIcon from '@/shared/ui/icon/ProfileIcon.vue'
import ThemeIcon from '@/shared/ui/icon/ThemeIcon.vue'
import DesktopAccountAvatar from '@/shared/ui/profile/DesktopAccountAvatar.vue'
import DesktopSegmentedControl from '@/shared/ui/segmented-control/DesktopSegmentedControl.vue'
import { useThemePreference } from '@/theme/useThemePreference'

defineProps<{ profile: ResolvedUserProfile, version?: string }>()
const emit = defineEmits<{
  openProfile: []
  command: [id: DesktopCommandId]
}>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const moon = useTemplateRef<HTMLSpanElement>('moon')
const { snapshot, pending, update } = useThemePreference(language, moon)
const mode = computed(() => snapshot.value.preference.id === 'system' ? 'system' : snapshot.value.active.descriptor.appearance)
const themeIcons = { system: Desktop20Regular, light: WeatherSunny20Regular, dark: WeatherMoon20Regular }
const modes = computed(() => [
  { value: 'system', label: t('desktop.settings.themeSystem') },
  { value: 'light', label: t('desktop.settings.themeLight') },
  { value: 'dark', label: t('desktop.settings.themeDark') },
] as const)
const profileButton = useTemplateRef<HTMLButtonElement>('profileButton')
const helpOpen = shallowRef(false)
const helpTheme = {
  borderRadius: 'var(--buddy-menu-radius)',
  fontSizeSmall: '13px',
  peers: {
    Popover: {
      space: '12px',
      boxShadow: '0 0 0 1px var(--buddy-border-subtle), var(--buddy-shadow-soft)',
    },
  },
}
const helpCommands = [
  ['help.openDocumentation', BookOpen20Regular],
  ['help.feedback', Chat20Regular],
  ['help.openRepository', Code20Regular],
  ['help.openLogsDirectory', Folder20Regular],
] as const
const helpOptions = computed<DropdownOption[]>(() => helpCommands.map(([key, icon]) => ({
  key,
  label: t(`desktop.command.${key}`),
  icon: () => h(DesktopIcon, { component: icon }),
})))

onMounted(() => {
  if (document.activeElement?.matches(':focus-visible'))
    profileButton.value?.focus({ preventScroll: true })
})

function selectHelp(key: string | number) {
  const command = helpCommands.find(([id]) => id === key)
  if (command)
    emit('command', command[0])
}
</script>

<template>
  <div class="desktop-account-menu grid w-max min-w-[14.5rem] max-w-[var(--buddy-menu-max-width)] grid-cols-1 gap-menu-gap p-1.5 text-[13px] text-fg">
    <div class="mx-1 mb-0.5 flex min-w-0 items-center gap-2.5 border-b border-b-solid border-b-border px-1 pt-1 pb-2.5 [contain:inline-size]">
      <DesktopAccountAvatar size="small" :avatar-url="profile.avatarUrl" :initials="profile.initials" />
      <strong class="truncate text-[14px] font-600">{{ profile.userName }}</strong>
    </div>
    <button ref="profileButton" type="button" class="ui-menu-item" @click="emit('openProfile')">
      <DesktopIcon :component="ProfileIcon" size="var(--buddy-menu-icon-size)" />
      {{ t('desktop.settings.category.profile') }}
    </button>
    <div class="flex min-h-menu-row items-center gap-2 px-2 text-strong">
      <DesktopIcon :component="ThemeIcon" size="var(--buddy-menu-icon-size)" />
      <span class="flex-1">{{ t('desktop.settings.theme') }}</span>
      <DesktopSegmentedControl
        compact :aria-label="t('desktop.settings.theme')" :model-value="mode" :options="modes" :disabled="pending"
        @update:model-value="update($event === 'system' ? 'system' : `lexora.themes.classic-${$event}`)"
      >
        <template #option="{ option }">
          <NTooltip :delay="350" :disabled="pending" :animated="false">
            <template #trigger>
              <span :ref="option.value === 'dark' ? 'moon' : undefined" class="inline-flex items-center">
                <DesktopIcon :component="themeIcons[option.value]" :size="15" />
                <span class="sr-only">{{ option.label }}</span>
              </span>
            </template>
            {{ option.label }}
          </NTooltip>
        </template>
      </DesktopSegmentedControl>
    </div>
    <NDropdown
      v-model:show="helpOpen" trigger="hover" placement="right-end" :to="false" :options="helpOptions"
      size="small" :theme-overrides="helpTheme" :duration="220" :node-props="() => ({ role: 'menuitem' })" @select="selectHelp"
    >
      <button
        type="button" class="ui-menu-item aria-expanded:bg-hover" aria-haspopup="menu" :aria-expanded="helpOpen"
        @click="helpOpen = true" @keydown.right.prevent="helpOpen = true" @keydown.left.prevent="helpOpen = false" @keydown.tab="helpOpen = false"
      >
        <DesktopIcon :component="QuestionCircle20Regular" size="var(--buddy-menu-icon-size)" />
        {{ t('desktop.menu.help') }}
        <DesktopIcon class="ml-auto text-muted" :component="ChevronRight16Regular" :size="14" />
      </button>
    </NDropdown>
    <button type="button" class="ui-menu-item" @click="emit('command', 'app.checkUpdates')">
      <DesktopIcon :component="ArrowSync20Regular" size="var(--buddy-menu-icon-size)" />
      {{ t('desktop.account.checkUpdates') }}
      <span class="ml-auto truncate text-muted text-[11px]">{{ version }}</span>
    </button>
  </div>
</template>

<style scoped lang="scss">
@media (prefers-reduced-motion: no-preference) {
  .desktop-account-menu :deep(.n-tabs-capsule) {
    transition-duration: 210ms;
    transition-timing-function: cubic-bezier(0.2, 0.72, 0.25, 1);
  }
}
</style>
