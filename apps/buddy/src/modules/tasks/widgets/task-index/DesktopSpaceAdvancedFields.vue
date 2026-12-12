<script setup lang="ts">
import type { SelectOption } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskSpaceInput, TaskSpacePrimaryDirectoryInput } from '@/modules/tasks/state/task-index/typing'
import { NFormItem, NSelect } from 'naive-ui'
import { computed, h } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSpaceAdditionalDirectoriesField from './DesktopSpaceAdditionalDirectoriesField.vue'

const props = defineProps<{
  language: BuddyLocale
  directories: readonly TaskSpacePrimaryDirectoryInput[]
  limitReached: boolean
  directoryDisabled: boolean
  saving: boolean
}>()
const emit = defineEmits<{ add: [], remove: [index: number] }>()
const memory = defineModel<TaskSpaceInput['memoryScope']>('memory', { required: true })
const { t } = useBuddyI18n(() => props.language)
const memoryOptions = computed(() => [
  { label: t('desktop.tasks.spaceMemoryDefault'), value: 'personal_and_space', description: t('desktop.tasks.spaceMemoryDefaultDescription') },
  { label: t('desktop.tasks.spaceMemoryIsolated'), value: 'space_only', description: t('desktop.tasks.spaceMemoryIsolatedDescription') },
])
function renderMemoryLabel(option: SelectOption, selected: boolean) {
  return selected
    ? option.label as string
    : h('div', { class: 'grid min-w-0 max-w-[24rem] gap-1 py-1 whitespace-normal' }, [
        h('strong', option.label as string),
        h('small', { class: 'text-muted' }, option.description as string),
      ])
}
</script>

<template>
  <div class="grid min-w-0 gap-3">
    <NFormItem :label="t('desktop.tasks.spaceMemory')" :show-feedback="false">
      <NSelect v-model:value="memory" :disabled="saving" :to="false" :options="memoryOptions" :render-label="renderMemoryLabel" />
    </NFormItem>
    <DesktopSpaceAdditionalDirectoriesField :directories="directories" :disabled="directoryDisabled" :limit-reached="limitReached" :language="language" @add="emit('add')" @remove="emit('remove', $event)" />
  </div>
</template>
