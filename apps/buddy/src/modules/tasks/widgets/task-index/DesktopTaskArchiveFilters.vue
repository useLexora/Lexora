<script setup lang="ts">
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Search20Regular } from '@vicons/fluent'
import { NInput } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopTaskSpaceFilter from './DesktopTaskSpaceFilter.vue'

const props = defineProps<{ spaces: readonly LocalSpace[], disabled: boolean, language: BuddyLocale }>()
const query = defineModel<string>('query', { required: true })
const spaceId = defineModel<string | null | undefined>('spaceId')
const { t } = useBuddyI18n(() => props.language)
</script>

<template>
  <div class="desktop-task-archive-filters grid grid-cols-[minmax(0,1fr)_10rem] gap-3">
    <NInput v-model:value="query" clearable :disabled="disabled" :placeholder="t('desktop.archive.search')" :aria-label="t('desktop.archive.search')" class="min-w-0">
      <template #prefix>
        <DesktopIcon :component="Search20Regular" :size="18" class="text-muted" />
      </template>
    </NInput>
    <DesktopTaskSpaceFilter v-model:space-id="spaceId" :spaces="spaces" :language="language" :disabled="disabled" data-testid="task-archive-space-filter" />
  </div>
</template>

<style scoped lang="scss">
@container (max-width: 360px) {
  .desktop-task-archive-filters {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
