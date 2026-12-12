<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskSpacePrimaryDirectoryInput } from '@/modules/tasks/state/task-index/typing'
import { Add16Regular, Folder20Regular, Info16Regular } from '@vicons/fluent'
import { NButton, NInput, NTooltip } from 'naive-ui'
import { computed, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  directories: readonly TaskSpacePrimaryDirectoryInput[]
  disabled: boolean
  limitReached: boolean
  language: BuddyLocale
}>()
const emit = defineEmits<{ add: [], remove: [index: number] }>()
const helpId = useId()
const hovered = shallowRef(false)
const focused = shallowRef(false)
const showHelp = computed(() => hovered.value || focused.value)
function dismissHelp() {
  hovered.value = false
  focused.value = false
}
const { t } = useBuddyI18n(() => props.language)
</script>

<template>
  <div class="desktop-space-additional-directories grid w-full min-w-0 gap-[0.55rem]">
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
      <div class="flex min-h-[24px] items-center gap-1 text-[13px] font-550 text-strong">
        {{ t('desktop.tasks.spaceAdditionalDirectories') }}
        <NTooltip trigger="manual" placement="top-start" :show="showHelp" :to="false">
          <template #trigger>
            <NButton
              quaternary size="tiny" class="buddy-icon-button" :aria-label="t('desktop.tasks.spaceAdditionalHelp')" :aria-describedby="showHelp ? helpId : undefined"
              @mouseenter="hovered = true" @mouseleave="hovered = false" @focus="focused = true" @blur="focused = false" @keydown.esc.stop.prevent="dismissHelp"
            >
              <DesktopIcon class="text-muted" :component="Info16Regular" :size="16" />
            </NButton>
          </template>
          <span :id="helpId" class="block max-w-[min(280px,70vw)] text-xs font-normal leading-relaxed">{{ t('desktop.tasks.spaceAdditionalDirectoriesDescription') }}</span>
        </NTooltip>
      </div>
      <NButton quaternary size="tiny" :disabled="disabled || limitReached" @click="emit('add')">
        <template #icon>
          <DesktopIcon :component="Add16Regular" :size="14" />
        </template>
        {{ t('desktop.tasks.addSpaceDirectory') }}
      </NButton>
    </div>
    <div v-if="directories.length" class="grid max-h-[12rem] gap-2 overflow-y-auto">
      <div v-for="(directory, index) in directories" :key="directory.id ?? directory.root" class="flex min-w-0 items-center gap-2">
        <NInput readonly :value="directory.root" class="min-w-0 flex-1">
          <template #prefix>
            <DesktopIcon :component="Folder20Regular" />
          </template>
        </NInput>
        <NButton :disabled="disabled" @click="emit('remove', index)">
          {{ t('desktop.tasks.removeSpaceWorkingDirectory') }}
        </NButton>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.desktop-space-additional-directories :deep(.n-input__input-el) {
  font-family: var(--buddy-font-mono);
  font-size: 0.75rem;
}
</style>
