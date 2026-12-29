<script setup lang="ts">
import type { AppIconId, AppIconSnapshot, CustomAppIconId } from '@buddy-electron/shared/desktopAppIcon'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { APP_ICON_PRESETS, isCustomAppIcon } from '@buddy-electron/shared/desktopAppIcon'
import { Add20Regular, Delete16Regular, ImageOff20Regular } from '@vicons/fluent'
import { NPopconfirm, NTooltip } from 'naive-ui'
import { useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ language: BuddyLocale, snapshot: AppIconSnapshot, busy: boolean, mode?: 'preferences' | 'upgrade' }>()
const emit = defineEmits<{ select: [id: AppIconId], remove: [id: CustomAppIconId], upload: [files: FileList] }>()
const { t } = useBuddyI18n(() => props.language)
const input = useTemplateRef<HTMLInputElement>('input')

function chooseFiles() {
  const picker = input.value
  if (picker?.files?.length) {
    emit('upload', picker.files)
    picker.value = ''
  }
}

function label(id: AppIconId, index: number) {
  return isCustomAppIcon(id)
    ? t('desktop.settings.appIcon.uploaded', { index: index - APP_ICON_PRESETS.length + 1 })
    : t(`desktop.settings.appIcon.${id}`)
}

function remove(id: AppIconId) {
  if (isCustomAppIcon(id))
    emit('remove', id)
}
</script>

<template>
  <div role="group" class="app-icon-options grid min-w-0 gap-2" :data-mode="mode" :aria-busy="busy">
    <input ref="input" type="file" :multiple="!mode" class="hidden" accept=".png,.jpg,.jpeg,.webp,.ico" :disabled="busy" @change="chooseFiles">
    <div v-for="({ id, preview }, index) in snapshot.icons" :key="id" class="relative min-w-0">
      <button
        type="button" :disabled="busy || !preview" :aria-label="label(id, index)" :aria-pressed="id === snapshot.selected"
        class="app-icon-option grid w-full cursor-pointer place-items-center border border-solid rounded-[21%] bg-transparent p-1.5 transition-state-colors disabled:cursor-not-allowed"
        :class="id === snapshot.selected ? 'border-accent' : 'border-transparent hover:bg-hover'"
        @click="emit('select', id)"
      >
        <img v-if="preview" class="app-icon-preview rounded-[18%]" :src="preview" alt="" draggable="false">
        <span v-else class="app-icon-preview grid place-items-center text-muted" aria-hidden="true">
          <DesktopIcon :component="ImageOff20Regular" :size="24" />
        </span>
      </button>
      <NPopconfirm
        v-if="!mode && isCustomAppIcon(id)" :positive-text="t('common.delete')" :negative-text="t('common.cancel')"
        :positive-button-props="{ type: 'error' }" :show-icon="false" @positive-click="remove(id)"
      >
        <template #trigger>
          <button
            type="button" :disabled="busy" :aria-label="t('desktop.settings.appIcon.remove', { name: label(id, index) })"
            class="ui-focus-ring absolute right-1 top-1 grid size-6 cursor-pointer place-items-center border-0 rounded-micro bg-surface text-muted shadow-soft transition-state-colors hover:text-danger"
          >
            <DesktopIcon :component="Delete16Regular" :size="16" />
          </button>
        </template>
        <div class="flex max-w-64 items-center gap-3">
          <img v-if="preview" :src="preview" alt="" class="size-9 shrink-0 rounded-icon">
          <span>{{ t(id === snapshot.active && id === snapshot.selected ? 'desktop.settings.appIcon.removeActive' : 'desktop.settings.appIcon.removeConfirm') }}</span>
        </div>
      </NPopconfirm>
    </div>
    <NTooltip :delay="400">
      <template #trigger>
        <button
          type="button" :disabled="busy" :aria-label="t('desktop.settings.appIcon.add')"
          class="app-icon-option app-icon-add grid min-w-0 cursor-pointer place-items-center border border-transparent rounded-[21%] bg-transparent p-1.5 text-muted transition-state-colors hover:(bg-hover text-fg)"
          @click="input?.click()"
        >
          <span class="app-icon-preview grid place-items-center border-2 border-dashed border-border-strong rounded-[18%]" aria-hidden="true">
            <DesktopIcon :component="Add20Regular" :size="30" />
          </span>
        </button>
      </template>
      {{ t('desktop.settings.appIcon.add') }}
    </NTooltip>
  </div>
</template>

<style scoped lang="scss">
.app-icon-options {
  grid-template-columns: repeat(auto-fill, min(7rem, (100% - 1rem) / 3));

  &[data-mode='preferences'] {
    grid-template-columns: repeat(auto-fill, min(5rem, (100% - 1.5rem) / 4));
  }

  &[data-mode='upgrade'] {
    grid-template-columns: none;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);

    .app-icon-add {
      position: relative;
      inset-inline-start: calc(0.375rem + 1px);
    }
  }
}

.app-icon-preview {
  box-sizing: border-box;
  width: 100%;
  aspect-ratio: 1;
}

.app-icon-option:focus-visible {
  outline: 2px solid var(--buddy-focus-ring);
  outline-offset: 3px;
}
</style>
