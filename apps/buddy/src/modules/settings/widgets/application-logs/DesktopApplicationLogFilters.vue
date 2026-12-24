<script setup lang="ts">
import type { ApplicationLogLaunch, ApplicationLogQuery } from '@buddy-shared/diagnostics/applicationLog'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { APPLICATION_LOG_CATEGORIES } from '@buddy-shared/diagnostics/applicationLog'
import { Search20Regular } from '@vicons/fluent'
import { NInput, NSelect } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { formatLogTime } from '../../model/applicationLogPresentation'

const props = defineProps<{ language: BuddyLocale, launches: ApplicationLogLaunch[], currentLaunchId?: string }>()
const launch = defineModel<string>('launch', { required: true })
const category = defineModel<NonNullable<ApplicationLogQuery['category']>>('category', { required: true })
const level = defineModel<NonNullable<ApplicationLogQuery['level']>>('level', { required: true })
const search = defineModel<string>('search', { required: true })
const { t } = useBuddyI18n(() => props.language)
const launchOptions = computed(() => [
  { value: 'current', label: t('applicationLogs.currentLaunch') },
  { value: 'all', label: t('applicationLogs.allLaunches') },
  ...props.launches.filter(item => item.launchId !== props.currentLaunchId).map(item => ({ value: item.launchId, label: `${formatLogTime(item.firstRecordedAt, props.language, true)} · v${item.appVersion}` })),
])
const categoryOptions = computed(() => [
  { value: 'all', label: t('applicationLogs.allCategories') },
  ...APPLICATION_LOG_CATEGORIES.map(value => ({ value, label: t(`applicationLogs.category.${value}`) })),
])
const levelOptions = computed(() => (['all', 'error', 'warn', 'info', 'debug'] as const).map(value => ({ value, label: t(`applicationLogs.level.${value}`) })))
</script>

<template>
  <div class="log-filters grid flex-none gap-[0.65rem]">
    <div data-settings-target="logs.search" class="log-filters__search flex items-center gap-2">
      <NInput v-model:value="search" size="small" clearable :maxlength="256" :placeholder="t('applicationLogs.search')" :aria-label="t('applicationLogs.search')">
        <template #prefix>
          <DesktopIcon :component="Search20Regular" />
        </template>
      </NInput>
    </div>
    <div class="log-filters__selectors grid grid-cols-[minmax(10rem,_1.4fr)_minmax(8rem,_1fr)_minmax(6rem,_0.65fr)] gap-2">
      <NSelect v-model:value="launch" data-settings-target="logs.launch" size="small" :options="launchOptions" :aria-label="t('applicationLogs.launch')" class="log-filters__launch" />
      <NSelect v-model:value="category" data-settings-target="logs.category" size="small" :options="categoryOptions" :aria-label="t('applicationLogs.category')" />
      <NSelect v-model:value="level" data-settings-target="logs.level" size="small" :options="levelOptions" :aria-label="t('applicationLogs.level')" />
    </div>
  </div>
</template>

<style scoped lang="scss">
.log-filters__search > :first-child { min-width: 0; flex: 1; }
@media (max-width: 1000px) {
  .log-filters__selectors { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .log-filters__launch { grid-column: 1 / -1; }
}
</style>
