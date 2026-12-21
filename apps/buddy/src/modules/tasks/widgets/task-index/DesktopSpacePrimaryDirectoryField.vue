<script setup lang="ts">
import type { LinuxTarget } from '../space/spaceLocationHints'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss16Regular, Folder16Regular, ShieldCheckmark16Regular } from '@vicons/fluent'
import { NButton, NInput } from 'naive-ui'
import { useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ disabled: boolean, language: BuddyLocale, path?: string, remote?: LinuxTarget['kind'], showTrust: boolean }>()
const emit = defineEmits<{ removePrimary: [], selectPrimary: [], selectPackage: [] }>()
const { t } = useBuddyI18n(() => props.language)
const fieldId = useId()
const hintId = useId()
</script>

<template>
  <div class="desktop-space-primary-directory grid gap-[6px]">
    <label :for="fieldId" class="desktop-space-dialog__label">{{ t('desktop.tasks.spaceWorkingDirectory') }}</label>
    <div class="flex min-w-0 items-center gap-2">
      <NInput
        class="min-w-0 flex-1" readonly :input-props="{ 'id': fieldId, 'aria-describedby': showTrust ? hintId : undefined }"
        :placeholder="t(remote ? 'desktop.wsl.noDirectory' : 'desktop.tasks.spaceManagedWorkspace')" :value="path ?? ''"
      >
        <template #prefix>
          <DesktopIcon class="text-muted" :component="Folder16Regular" :size="16" />
        </template>
      </NInput>
      <NButton :disabled="disabled" @click="emit('selectPrimary')">
        {{ t(path ? 'desktop.tasks.changeSpaceWorkingDirectory' : 'desktop.tasks.selectSpaceWorkingDirectory') }}
      </NButton>
      <NButton v-if="path && !remote" class="buddy-icon-button" quaternary :disabled="disabled" :aria-label="t('desktop.tasks.removeSpaceWorkingDirectory')" @click="emit('removePrimary')">
        <DesktopIcon :component="Dismiss16Regular" :size="16" />
      </NButton>
    </div>
    <p v-if="showTrust" :id="hintId" class="m-0 flex items-start gap-1.5 text-xs leading-relaxed text-muted">
      <DesktopIcon class="mt-[2px] shrink-0" :component="ShieldCheckmark16Regular" :size="14" />
      {{ t(remote ? 'desktop.wsl.trust' : 'desktop.tasks.spaceWorkingDirectoryTrust') }}
    </p>
    <p v-else-if="remote === 'wsl' && !path && !disabled" class="m-0 flex flex-wrap items-baseline gap-x-2 text-xs leading-relaxed text-muted">
      {{ t('desktop.wsl.firstBrowse') }}
      <NButton text type="primary" size="tiny" @click="emit('selectPackage')">
        {{ t('desktop.wsl.installLocal') }}
      </NButton>
    </p>
  </div>
</template>

<style scoped lang="scss">
.desktop-space-primary-directory :deep(.n-input__input-el) {
  font-family: var(--buddy-font-mono);
  font-size: 13px;
}
</style>
