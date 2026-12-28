<script setup lang="ts">
import type { TaskAttentionColor, TaskAttentionColorToken, TaskAttentionEntryPreferences, TaskAttentionMessageType } from '@buddy-electron/shared/desktopApi'
import type { ApplicationSettingsProps } from './typing'
import type { TaskAttentionCustomPaletteId, TaskAttentionCustomPaletteRow, TaskAttentionLightnessStop } from '@/shared/ui/taskAttention'
import { DEFAULT_TASK_ATTENTION_PREFERENCES, TASK_ATTENTION_COLOR_TOKENS, TASK_ATTENTION_MESSAGE_TYPES } from '@buddy-electron/shared/desktopApi'
import { NPopover, NSpin, NSwitch } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { isTaskAttentionColorToken, TASK_ATTENTION_CUSTOM_PALETTE, TASK_ATTENTION_LIGHTNESS_STOPS, TASK_ATTENTION_PALETTE_WHEEL, taskAttentionColor } from '@/shared/ui/taskAttention'
import { useSettingMutation } from '../../state/useSettingMutation'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'

type SettingField = TaskAttentionMessageType | 'spaceMerge'

const props = defineProps<ApplicationSettingsProps>()
const { t } = useBuddyI18n(() => props.language)
const { pending, failed, save } = useSettingMutation<SettingField>(patch => props.updateSettings(patch))
const preferences = computed(() => props.config?.desktop.chat?.taskAttention ?? DEFAULT_TASK_ATTENTION_PREFERENCES)
const openCustom = shallowRef<TaskAttentionMessageType | null>(null)
const wheelGradient = `conic-gradient(from 30deg, ${TASK_ATTENTION_PALETTE_WHEEL.join(', ')})`

function label(type: TaskAttentionMessageType) {
  return t(`desktop.settings.taskAttention.${type}`)
}

function description(type: TaskAttentionMessageType) {
  return t(`desktop.settings.taskAttention.${type}Description`)
}

function saveEntry(type: TaskAttentionMessageType, patch: Partial<TaskAttentionEntryPreferences>) {
  // Send only the changed entry as a fresh plain object: spreading the readonly config keeps Vue proxies
  // inside the payload and Electron's structured clone rejects them before the save reaches the main process.
  void save(type, { desktop: { chat: { taskAttention: { [type]: { ...patch } } } } })
}

function saveSpaceMerge(enabled: boolean) {
  void save('spaceMerge', { desktop: { chat: { taskAttention: { spaceMerge: enabled } } } })
}

function currentColor(type: TaskAttentionMessageType): string {
  return preferences.value[type].color
}

function isDefaultSelected(type: TaskAttentionMessageType, token: TaskAttentionColorToken): boolean {
  return currentColor(type) === token
}

function customColor(type: TaskAttentionMessageType): string | null {
  const color = currentColor(type)
  return isTaskAttentionColorToken(color) ? null : color
}

function isCustomSelected(type: TaskAttentionMessageType, color: string): boolean {
  return customColor(type)?.toLowerCase() === color
}

function pickDefault(type: TaskAttentionMessageType, token: TaskAttentionColorToken) {
  openCustom.value = null
  saveEntry(type, { color: token })
}

function pickCustom(type: TaskAttentionMessageType, color: string) {
  openCustom.value = null
  saveEntry(type, { color: color as TaskAttentionColor })
}

function hueLabel(id: TaskAttentionCustomPaletteId) {
  return t(`desktop.settings.taskAttention.paletteHue.${id}`)
}

function lightnessLabel(stop: TaskAttentionLightnessStop) {
  return t(`desktop.settings.taskAttention.paletteLightness.${stop}`)
}

function cellLabel(row: TaskAttentionCustomPaletteRow, index: number, hex: string) {
  return `${hueLabel(row.id)} ${lightnessLabel(TASK_ATTENTION_LIGHTNESS_STOPS[index]!)} ${hex.toUpperCase()}`
}

// Near-white cells need a hairline edge to stay visible on the light raised surface.
function isPaleCell(row: TaskAttentionCustomPaletteRow, index: number) {
  return row.id === 'white' || (row.id === 'silver' && index <= 1)
}

function colorLabel(color: TaskAttentionColorToken) {
  return t(`desktop.settings.taskAttentionColor.${color}`)
}
</script>

<template>
  <section class="desktop-task-attention-settings grid gap-[0.6rem]" :aria-label="t('desktop.settings.taskAttention.title')">
    <header class="grid gap-[0.2rem]">
      <h3 class="m-0 text-[0.82rem] font-600">
        {{ t('desktop.settings.taskAttention.title') }}
      </h3>
      <p class="m-0 text-muted text-[0.7rem] leading-[1.5]">
        {{ t('desktop.settings.taskAttention.description') }}
      </p>
    </header>
    <DesktopSettingsGroup>
      <DesktopSettingRow
        v-for="type in TASK_ATTENTION_MESSAGE_TYPES"
        :key="type"
        :label="label(type)"
        :description="description(type)"
        :error="failed.has(type) ? error ?? t('desktop.settings.saveFailed') : null"
      >
        <div class="desktop-task-attention-settings__controls flex flex-wrap items-center justify-end gap-x-2 gap-y-2">
          <div
            class="desktop-task-attention-settings__defaults flex flex-wrap items-center justify-end gap-1.5"
            role="radiogroup"
            :aria-label="t('desktop.settings.taskAttention.palette', { type: label(type) })"
            :data-role="`default-palette-${type}`"
          >
            <button
              v-for="color in TASK_ATTENTION_COLOR_TOKENS"
              :key="color"
              class="desktop-task-attention-settings__swatch grid place-items-center w-[1.35rem] h-[1.35rem] p-0 border-0 rounded-full cursor-pointer"
              :class="{ 'is-selected': isDefaultSelected(type, color) }"
              :style="{ '--swatch-color': taskAttentionColor(color) }"
              type="button"
              role="radio"
              :aria-checked="isDefaultSelected(type, color)"
              :aria-label="colorLabel(color)"
              :title="colorLabel(color)"
              :disabled="pending.has(type)"
              @click="pickDefault(type, color)"
            >
              <span class="desktop-task-attention-settings__dot block w-[0.95rem] h-[0.95rem] rounded-full" aria-hidden="true" />
            </button>
          </div>
          <NPopover
            trigger="click"
            placement="bottom-end"
            :show-arrow="false"
            :disabled="pending.has(type)"
            :show="openCustom === type"
            @update:show="visible => openCustom = visible ? type : null"
          >
            <template #trigger>
              <button
                class="desktop-task-attention-settings__custom-trigger grid place-items-center p-0 border-0 bg-transparent cursor-pointer"
                :class="{ 'is-selected': customColor(type) !== null }"
                :style="{ '--custom-color': customColor(type) ?? undefined }"
                type="button"
                :disabled="pending.has(type)"
                :aria-label="t('desktop.settings.taskAttention.customPalette')"
                :title="t('desktop.settings.taskAttention.customPalette')"
                aria-haspopup="dialog"
                :aria-expanded="openCustom === type"
                :data-role="`custom-palette-${type}`"
              >
                <span class="desktop-task-attention-settings__custom-hex" :style="{ background: customColor(type) ?? wheelGradient }" aria-hidden="true" />
              </button>
            </template>
            <div
              class="desktop-task-attention-settings__matrix"
              role="radiogroup"
              :aria-label="t('desktop.settings.taskAttention.customPalette')"
              :data-role="`custom-grid-${type}`"
            >
              <div class="desktop-task-attention-settings__matrix-row is-header" aria-hidden="true">
                <span class="desktop-task-attention-settings__matrix-label" />
                <span
                  v-for="stop in TASK_ATTENTION_LIGHTNESS_STOPS"
                  :key="stop"
                  class="desktop-task-attention-settings__matrix-col"
                >{{ lightnessLabel(stop) }}</span>
              </div>
              <div
                v-for="row in TASK_ATTENTION_CUSTOM_PALETTE"
                :key="row.id"
                class="desktop-task-attention-settings__matrix-row"
                :data-role="`custom-row-${row.id}`"
              >
                <span class="desktop-task-attention-settings__matrix-label">{{ hueLabel(row.id) }}</span>
                <button
                  v-for="(hex, index) in row.colors"
                  :key="hex"
                  class="desktop-task-attention-settings__cell"
                  :class="{
                    'is-selected': isCustomSelected(type, hex),
                    'is-metal': row.metal,
                    'is-pale': isPaleCell(row, index),
                  }"
                  :style="{ '--cell-color': hex }"
                  type="button"
                  role="radio"
                  :aria-checked="isCustomSelected(type, hex)"
                  :aria-label="cellLabel(row, index, hex)"
                  :title="cellLabel(row, index, hex)"
                  :disabled="pending.has(type)"
                  @click="pickCustom(type, hex)"
                >
                  <span class="desktop-task-attention-settings__cell-fill" aria-hidden="true" />
                </button>
              </div>
            </div>
          </NPopover>
          <NSwitch
            :aria-label="t('desktop.settings.taskAttention.enable', { type: label(type) })"
            :round="false"
            :value="preferences[type].enabled"
            :disabled="pending.has(type)"
            :data-role="`switch-${type}`"
            @update:value="enabled => saveEntry(type, { enabled })"
          />
          <NSpin v-if="pending.has(type)" size="small" />
        </div>
      </DesktopSettingRow>
      <DesktopSettingRow
        :label="t('desktop.settings.taskAttention.spaceMerge')"
        :description="t('desktop.settings.taskAttention.spaceMergeDescription')"
        :error="failed.has('spaceMerge') ? error ?? t('desktop.settings.saveFailed') : null"
      >
        <div class="desktop-task-attention-settings__controls flex flex-wrap items-center justify-end gap-x-2 gap-y-2">
          <NSwitch
            :aria-label="t('desktop.settings.taskAttention.spaceMergeEnable')"
            :round="false"
            :value="preferences.spaceMerge"
            :disabled="pending.has('spaceMerge')"
            data-role="space-merge-switch"
            @update:value="enabled => saveSpaceMerge(enabled)"
          />
          <NSpin v-if="pending.has('spaceMerge')" size="small" />
        </div>
      </DesktopSettingRow>
    </DesktopSettingsGroup>
  </section>
</template>

<style scoped lang="scss">
// Popover content is teleported out of this section, so custom properties used by the matrix live inside the
// template itself (cell colours) or on the trigger.
.desktop-task-attention-settings__swatch {
  background: transparent;
  outline: 2px solid transparent;
  outline-offset: 1px;
  transition: outline-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  &:hover,
  &:focus-visible,
  &.is-selected {
    outline-color: var(--swatch-color);
  }

  &:focus-visible {
    outline-offset: 2px;
  }

  &:disabled,
  &:disabled:hover {
    cursor: default;
    opacity: 0.6;
    outline-color: transparent;
  }

  // Disabled swatches keep the selection ring so users still see the saved colour.
  &:disabled.is-selected {
    outline-color: var(--swatch-color);
  }
}

.desktop-task-attention-settings__dot {
  background: var(--swatch-color);
}

.desktop-task-attention-settings__custom-trigger {
  --hex-shape: polygon(50% 0%, 93.3% 25%, 93.3% 75%, 50% 100%, 6.7% 75%, 6.7% 25%);
  width: 1.5rem;
  height: 1.5rem;
  outline: 2px solid transparent;
  outline-offset: 2px;
  transition: outline-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  &:hover,
  &:focus-visible,
  &.is-selected {
    outline-color: var(--custom-color, var(--buddy-focus-ring));
  }

  &:disabled,
  &:disabled:hover {
    cursor: default;
    opacity: 0.6;
    outline-color: transparent;
  }

  &:disabled.is-selected {
    outline-color: var(--custom-color, var(--buddy-focus-ring));
  }
}

.desktop-task-attention-settings__custom-hex {
  width: 1.35rem;
  height: 1.5rem;
  clip-path: var(--hex-shape);
}

.desktop-task-attention-settings__matrix {
  --cell-size: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.desktop-task-attention-settings__matrix-row {
  display: grid;
  grid-template-columns: 2.4rem repeat(5, var(--cell-size));
  gap: 0.25rem;
  align-items: center;
}

.desktop-task-attention-settings__matrix-label,
.desktop-task-attention-settings__matrix-col {
  font-size: 0.66rem;
  line-height: 1.2;
  color: var(--buddy-text-secondary);
  white-space: nowrap;
}

.desktop-task-attention-settings__matrix-label {
  text-align: right;
}

.desktop-task-attention-settings__matrix-col {
  text-align: center;
}

.desktop-task-attention-settings__cell {
  position: relative;
  width: var(--cell-size);
  height: var(--cell-size);
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  outline: 2px solid transparent;
  outline-offset: 2px;
  transition: outline-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  &:hover {
    filter: brightness(1.06);
  }

  &:focus-visible {
    outline-color: var(--buddy-focus-ring);
  }

  &:disabled {
    cursor: default;
    opacity: 0.6;
  }

  &.is-pale {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--buddy-text-strong) 18%, transparent);
  }

  &.is-selected {
    box-shadow: 0 0 0 2px var(--buddy-surface-raised), 0 0 0 4px var(--cell-color);

    &::after {
      position: absolute;
      inset: 6px;
      border-radius: 50%;
      background: rgb(255 255 255 / 0.92);
      box-shadow: 0 0 0 1px rgb(0 0 0 / 0.18);
      content: '';
    }
  }

  // Metallic families get a diagonal highlight; the stored colour itself stays flat for the row pulse.
  &.is-metal::before {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: linear-gradient(135deg, rgb(255 255 255 / 0.62) 0%, rgb(255 255 255 / 0.18) 30%, rgb(255 255 255 / 0) 50%, rgb(0 0 0 / 0.14) 100%);
    content: '';
    pointer-events: none;
  }
}

.desktop-task-attention-settings__cell-fill {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: var(--cell-color);
}
</style>
