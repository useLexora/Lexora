<script setup lang="ts">
import type { ModelSelectorPanel } from './typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { DismissCircle16Filled, Flash20Filled, Warning16Regular } from '@vicons/fluent'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ProviderIcon from '@/shared/ui/icon/ProviderIcon.vue'

const props = defineProps<{
  language: BuddyLocale
  modelLabel: string
  providerId: string
  selectedEffortLabel: string
  isEffortUnavailable: boolean
  isFastMode: boolean
  activePanel: ModelSelectorPanel | null
  canOpen: boolean
  canClearModel: boolean
  surface: 'compact' | 'field'
}>()

const emit = defineEmits<{ toggle: [panel: ModelSelectorPanel], clear: [] }>()
const buttonClass = 'ui-focus-ring transition-state-colors h-full border-0 rounded-control cursor-pointer py-0 disabled:(cursor-not-allowed opacity-50)'
const idleClass = 'bg-transparent enabled:hover:not-active:(bg-hover text-strong) enabled:active:(bg-pressed text-strong) focus-visible:(bg-hover text-strong)'
const activeClass = 'bg-accent-surface text-strong'

const { t } = useBuddyI18n(() => props.language)
const effortLabel = computed(() => props.isEffortUnavailable && props.selectedEffortLabel
  ? `${props.selectedEffortLabel} (${t('common.unavailable')})`
  : props.selectedEffortLabel)
const modelTriggerLabel = computed(() => effortLabel.value
  ? `${props.modelLabel} · ${effortLabel.value}`
  : props.modelLabel)
</script>

<template>
  <div
    class="desktop-model-selector__control relative min-w-0"
    :class="{ 'is-clearable': canClearModel }"
  >
    <ContentWindowTooltip :disabled="activePanel !== null">
      <template #trigger>
        <div
          class="desktop-model-selector__trigger inline-flex min-w-0 items-center text-[0.78rem]"
          :class="[
            surface === 'field' ? 'is-field w-full h-9 border border-solid border-border rounded-2 bg-raised' : 'is-compact h-control',
            { 'is-fast': isFastMode, 'pr-8': canClearModel },
          ]"
          role="group"
          :aria-label="modelTriggerLabel"
        >
          <button
            class="desktop-model-selector__model-button relative inline-flex min-w-0 grow items-center gap-[0.35rem] pr-[0.35rem]"
            :class="[
              buttonClass,
              activePanel === 'advanced' ? activeClass : [idleClass, isFastMode ? 'text-accent-text' : 'text-muted'],
              surface === 'field' ? 'pl-[0.7rem]' : 'justify-center',
            ]"
            type="button"
            aria-haspopup="menu"
            :aria-label="modelLabel"
            :aria-expanded="activePanel === 'advanced'"
            :disabled="!canOpen"
            @click="emit('toggle', 'advanced')"
          >
            <ProviderIcon class="desktop-model-selector__compact-icon flex-none" :provider-id="providerId" />
            <DesktopIcon v-if="isFastMode" class="desktop-model-selector__flash flex-none text-gold" :component="Flash20Filled" />
            <DesktopIcon v-if="isEffortUnavailable" class="desktop-model-selector__warning flex-none text-warning" :component="Warning16Regular" />
            <span class="desktop-model-selector__model min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {{ modelLabel }}
            </span>
          </button>
          <template v-if="effortLabel">
            <span class="desktop-model-selector__separator flex-none text-muted" aria-hidden="true">·</span>
            <button
              class="desktop-model-selector__effort flex-none pl-[0.35rem] pr-[0.45rem]"
              :class="[buttonClass, activePanel === 'main' ? activeClass : [idleClass, 'text-muted']]"
              type="button"
              :aria-label="`${t('desktop.chat.effort')} · ${effortLabel}`"
              :aria-expanded="activePanel === 'main'"
              :disabled="!canOpen"
              @click="emit('toggle', 'main')"
            >
              {{ effortLabel }}
            </button>
          </template>
        </div>
      </template>
      {{ modelTriggerLabel }}
    </ContentWindowTooltip>
    <button
      v-if="canClearModel"
      class="desktop-model-selector__clear absolute top-[50%] right-1 z-1 grid w-6 h-6 place-items-center border-0 rounded-[0.375rem] bg-transparent text-muted cursor-pointer opacity-0 p-0 pointer-events-none -translate-y-1/2 transition-opacity duration-80 ease-[ease] hover:(bg-hover text-muted outline-0) focus-visible:(bg-hover text-muted outline-0)"
      type="button"
      :aria-label="t('desktop.chat.clearModel')"
      @click="emit('clear')"
    >
      <DesktopIcon :component="DismissCircle16Filled" />
    </button>
  </div>
</template>

<style scoped lang="scss">
.desktop-model-selector__control {
  &.is-clearable:hover .desktop-model-selector__clear,
  &.is-clearable:has(.desktop-model-selector__clear:focus-visible) .desktop-model-selector__clear {
    opacity: 1;
    pointer-events: auto;
  }
}

.desktop-model-selector__compact-icon {
  display: var(--composer-model-icon-display, none);
  width: 18px;
  height: 18px;
  color: inherit;
}

.desktop-model-selector__trigger.is-compact {
  width: var(--composer-model-width, auto);
  max-width: var(--composer-model-max-width, 22rem);
  font-size: var(--composer-toolbar-font-size, 0.78rem);

  .desktop-model-selector__model-button {
    gap: var(--composer-model-gap, 0.35rem);
    padding-inline: var(--composer-model-padding, 0.55rem) var(--composer-model-padding, 0.35rem);
  }
}

.desktop-model-selector__model-button {
  font-size: inherit;
}

.desktop-model-selector__model {
  display: var(--composer-model-label-display, inline);
  font-weight: var(--composer-model-font-weight, 650);
}

.desktop-model-selector__separator,
.desktop-model-selector__effort {
  display: var(--composer-effort-display, inline);
  font-size: var(--composer-effort-font-size, inherit);
  white-space: nowrap;
}

.desktop-model-selector__flash,
.desktop-model-selector__warning {
  position: var(--composer-model-badge-position, static);
  inset: var(--composer-model-badge-inset, auto);
  font-size: var(--composer-model-badge-size, 1em);
}
</style>
