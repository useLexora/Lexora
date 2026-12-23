<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import {
  Alert20Regular,
  Archive20Regular,
  DataUsage20Regular,
  DocumentTextClock20Regular,
  Globe20Regular,
  Info20Regular,
  Keyboard20Regular,
  Mic20Regular,
  Open20Regular,
  PaintBrush20Regular,
  PlugConnected20Regular,
  Server20Regular,
  Settings20Regular,
  TextDescription20Regular,
  Window20Regular,
} from '@vicons/fluent'
import { computed } from 'vue'

import { useRoute } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DataStorageIcon from '@/shared/ui/icon/DataStorageIcon.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopPluginIcon from '@/shared/ui/icon/DesktopPluginIcon.vue'
import ModelIcon from '@/shared/ui/icon/ModelIcon.vue'
import ProfileIcon from '@/shared/ui/icon/ProfileIcon.vue'
import RuntimeIcon from '@/shared/ui/icon/RuntimeIcon.vue'
import SkillIcon from '@/shared/ui/icon/SkillIcon.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import DesktopWorkspaceSidebarIdentity from '@/shared/ui/workspace-sidebar/DesktopWorkspaceSidebarIdentity.vue'
import { settingsModuleLocation, settingsNavigationSections } from '../../model/settingsNavigation'
import { settingsText } from '../../model/settingsRegistry'
import { useSettingsContext } from '../../settingsContext'
import SettingsSearch from './SettingsSearch.vue'

const props = defineProps<{
  appSidebarCollapsed: boolean
  language: BuddyLocale
}>()
const route = useRoute()
const { registry, appInfo } = useSettingsContext()
const { t } = useBuddyI18n(() => props.language)
const icons = { 'general': Settings20Regular, 'profile': ProfileIcon, 'appearance': PaintBrush20Regular, 'notifications': Alert20Regular, 'speech': Mic20Regular, 'shortcuts': Keyboard20Regular, 'task-archive': Archive20Regular, 'models': ModelIcon, 'runtime': RuntimeIcon, 'prompts': TextDescription20Regular, 'mcp': PlugConnected20Regular, 'skills': SkillIcon, 'usage': DataUsage20Regular, 'web': Globe20Regular, 'browser': Window20Regular, 'file-opening': Open20Regular, 'storage': DataStorageIcon, 'proxy': Server20Regular, 'logs': DocumentTextClock20Regular, 'about': Info20Regular }
const activeModuleId = computed(() => route.meta.settingsModule ?? route.params.moduleId)
const visibleGroups = computed(() => {
  const platform = appInfo.value?.platform
  return settingsNavigationSections.map(section => ({
    ...section,
    modules: registry.modules.value
      .filter(module => module.section === section.id)
      .map(module => ({ ...module, isExperimental: Boolean(platform && module.experimental?.platforms.includes(platform)) })),
  })).filter(section => section.modules.length)
})
const visibleModules = computed(() => visibleGroups.value.flatMap(group => group.modules))
</script>

<template>
  <nav class="desktop-settings-sidebar flex w-workspace-sidebar h-full min-h-0 flex-none flex-col border-r-1 border-r-solid border-r-border bg-workspace-sidebar" data-theme-surface="layout">
    <SettingsSearch :language="language" :modules="visibleModules">
      <template #title>
        <DesktopWorkspaceSidebarIdentity :label="t('desktop.navigation.settings')" :visible="appSidebarCollapsed" />
      </template>
      <div class="flex min-h-0 flex-1 flex-col gap-[1.15rem] overflow-y-auto py-[0.9rem] px-[0.7rem]">
        <section v-for="group in visibleGroups" :key="group.id" class="flex flex-none flex-col gap-[0.15rem]">
          <h2 class="mt-0 mr-0 mb-1 ml-0 py-0 px-[0.65rem] text-muted text-sidebar-section [font-weight:var(--buddy-sidebar-section-font-weight)] leading-[1.5]">
            {{ settingsText(group.title, language) }}
          </h2>
          <RouterLink
            v-for="module in group.modules"
            :key="module.id"
            class="desktop-settings-sidebar__item ui-focus-ring transition-state-colors flex w-full items-center gap-[0.65rem] border-0 rounded-[0.45rem] text-sidebar-item [font-weight:var(--buddy-sidebar-item-font-weight)] leading-[20px] px-[0.65rem] py-[0.4rem] text-left decoration-none"
            :class="activeModuleId === module.id ? 'is-active bg-nav-selected text-nav-foreground hover:bg-nav-selected-hover active:bg-nav-pressed' : 'bg-transparent text-fg hover:bg-nav-hover active:bg-nav-pressed'"
            :aria-current="activeModuleId === module.id ? 'page' : undefined"
            :to="settingsModuleLocation(module)"
          >
            <DesktopIcon v-if="module.category" :component="icons[module.category]" />
            <DesktopPluginIcon v-else :src="module.iconUrl" />
            <span class="min-w-0">{{ settingsText(module.title, language) }}</span>
            <DesktopExperimentalTag v-if="module.isExperimental" :language="language" data-testid="settings-experimental-tag" />
          </RouterLink>
        </section>
      </div>
    </SettingsSearch>
  </nav>
</template>
