<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW, defaultCustomModelMaxTokens } from '@buddy-shared/providers/providerInput'
import { NButton, NInputNumber } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{ language: BuddyLocale, disabled: boolean, allowDefaults?: boolean }>()
const contextWindow = defineModel<number | null>('contextWindow', { required: true })
const maxTokens = defineModel<number | null>('maxTokens', { required: true })
const { t } = useBuddyI18n(() => props.language)
const outputPresets = [2048, 4096, 8192, 16_384, 32_768, 65_536]
const contextPresets = [32_000, 64_000, 128_000, 200_000, 256_000, 1_000_000]
const windowLimit = computed(() => contextWindow.value ?? (props.allowDefaults ? DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW : null))
</script>

<template>
  <div class="desktop-model-token-fields grid grid-cols-2 items-start max-[700px]:grid-cols-1">
    <div class="grid min-w-0 gap-2" data-settings-target="models.contextWindow">
      <label class="grid gap-1">
        <span class="text-muted text-[0.7rem]">{{ t('desktop.providers.contextWindow') }}</span>
        <NInputNumber v-model:value="contextWindow" :min="1" :step="1000" :precision="0" :disabled="disabled" :placeholder="allowDefaults ? t('desktop.providers.contextWindowDefault', { value: DEFAULT_CUSTOM_MODEL_CONTEXT_WINDOW }) : undefined" />
      </label>
      <div class="flex flex-wrap gap-1" role="group" :aria-label="t('desktop.providers.contextWindow')">
        <NButton
          v-for="value in contextPresets" :key="value" size="tiny" :disabled="disabled"
          :type="contextWindow === value ? 'primary' : 'default'" :aria-pressed="contextWindow === value"
          @click="contextWindow = value"
        >
          {{ value === 1_000_000 ? '1M' : `${value / 1000}K` }}
        </NButton>
      </div>
    </div>
    <div class="grid min-w-0 gap-2" data-settings-target="models.maxTokens">
      <label class="grid gap-1">
        <span class="text-muted text-[0.7rem]">{{ t('desktop.providers.maxTokens') }}</span>
        <NInputNumber v-model:value="maxTokens" :min="1" :step="100" :precision="0" :disabled="disabled" :placeholder="allowDefaults ? t('desktop.providers.maxTokensDefault', { value: defaultCustomModelMaxTokens(windowLimit) }) : undefined" />
      </label>
      <div class="flex flex-wrap gap-1" role="group" :aria-label="t('desktop.providers.maxTokens')">
        <NButton
          v-for="value in outputPresets" :key="value" size="tiny" :disabled="disabled || (windowLimit !== null && value > windowLimit)"
          :type="maxTokens === value ? 'primary' : 'default'" :aria-pressed="maxTokens === value"
          @click="maxTokens = value"
        >
          {{ value.toLocaleString(language) }}
        </NButton>
      </div>
      <span v-if="windowLimit !== null && maxTokens !== null && maxTokens > windowLimit" class="text-[0.7rem]" role="alert">{{ t('desktop.providers.outputExceedsWindow') }}</span>
    </div>
  </div>
</template>
