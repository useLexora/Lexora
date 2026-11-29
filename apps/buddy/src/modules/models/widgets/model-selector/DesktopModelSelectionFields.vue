<script setup lang="ts">
import type { BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { PinnedModelRef, PinnedReasoningPolicy } from '../../model/modelSelection'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import {
  ChevronDown16Regular,
  Dismiss16Regular,
} from '@vicons/fluent'
import { NButton, NPopover } from 'naive-ui'
import { computed, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { displayedPinnedReasoning, modelKey, nextPinnedModel } from '../../model/modelSelection'
import DesktopModelPicker from './DesktopModelPicker.vue'
import DesktopReasoningPicker from './DesktopReasoningPicker.vue'

const props = withDefaults(defineProps<{
  disabled: boolean
  emptyLabel: string
  language: BuddyLocale
  modelLabel: string
  models: readonly LocalRuntimeModelOption[]
  providers?: readonly Pick<LocalProvider, 'id' | 'displayName'>[]
  reasoningPolicy?: PinnedReasoningPolicy
}>(), {
  providers: () => [],
  reasoningPolicy: 'resolve',
})
const model = defineModel<PinnedModelRef | null>({ required: true })
const { t } = useBuddyI18n(() => props.language)
const showModelPicker = shallowRef(false)
const showReasoningPicker = shallowRef(false)
const modelLabelId = useId()
const modelValueId = useId()
const reasoningLabelId = useId()
const reasoningValueId = useId()

const selectedModelKey = computed(() => model.value ? modelKey(model.value) : null)
const selectedModel = computed(() => {
  if (!model.value)
    return null
  return props.models.find(option => option.providerId === model.value?.providerId && option.modelId === model.value?.modelId) ?? null
})
const reasoningOptions = computed(() => selectedModel.value?.reasoningOptions.map(value => ({
  value,
  label: formatReasoningLabel(value),
})) ?? [])
const selectedReasoning = computed(() => displayedPinnedReasoning(selectedModel.value, model.value?.reasoning ?? null))
const reasoningDisplayLabel = computed(() => reasoningOptions.value.find(option => option.value === selectedReasoning.value)?.label
  ?? selectedReasoning.value)

const modelDisplayLabel = computed(() => {
  if (!model.value)
    return props.emptyLabel
  const provider = props.providers?.find(item => item.id === model.value?.providerId)
  const providerName = provider?.displayName ?? model.value.providerId
  return `${selectedModel.value?.displayName ?? model.value.modelId} · ${providerName}`
})

function onSelectModel(key: string) {
  if (props.disabled)
    return
  const found = props.models.find(option => modelKey(option) === key)
  if (!found)
    return
  if (key !== selectedModelKey.value)
    model.value = nextPinnedModel(found, model.value, props.reasoningPolicy)
  showModelPicker.value = false
  showReasoningPicker.value = false
}

function onSelectReasoning(reasoning: BuddyThinkingLevel) {
  if (props.disabled || !model.value || !selectedModel.value?.reasoningOptions.includes(reasoning))
    return
  model.value = { ...model.value, reasoning }
  showReasoningPicker.value = false
}

function clearModel() {
  if (props.disabled)
    return
  model.value = null
  showReasoningPicker.value = false
}

function formatReasoningLabel(value: BuddyThinkingLevel): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`
}
</script>

<template>
  <div class="border-y border-y-solid border-y-border">
    <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <span :id="modelLabelId" class="text-[13px] font-600 text-fg">{{ modelLabel }}</span>
      <div class="flex min-w-0 max-w-[min(100%,22rem)] items-center gap-1">
        <NPopover
          v-model:show="showModelPicker"
          trigger="click"
          placement="bottom-start"
          raw
          :show-arrow="false"
          :disabled="disabled"
          to=".buddy-app"
        >
          <template #trigger>
            <NButton
              quaternary
              size="small"
              class="buddy-model-picker min-w-0 max-w-full"
              :disabled="disabled"
              :aria-labelledby="`${modelLabelId} ${modelValueId}`"
              :aria-expanded="showModelPicker"
            >
              <span
                :id="modelValueId"
                class="min-w-0 flex-1 truncate text-left text-[13px]"
                :class="model ? 'text-fg font-500' : 'text-muted'"
              >
                {{ modelDisplayLabel }}
              </span>
              <DesktopIcon :component="ChevronDown16Regular" class="ml-2 shrink-0 text-muted" />
            </NButton>
          </template>

          <DesktopModelPicker
            :language="language"
            :models="models"
            :providers="providers ?? []"
            :selected-model-id="selectedModelKey"
            @select="onSelectModel"
          />
        </NPopover>
        <NButton v-if="model" quaternary size="small" class="buddy-icon-button shrink-0" :disabled="disabled" :aria-label="emptyLabel" @click="clearModel">
          <template #icon>
            <DesktopIcon :component="Dismiss16Regular" />
          </template>
        </NButton>
      </div>
    </div>
    <div v-if="reasoningOptions.length" class="flex flex-wrap items-center justify-between gap-3 border-t border-t-solid border-t-border px-4 py-3">
      <span :id="reasoningLabelId" class="text-[13px] font-600 text-fg">{{ t('desktop.chat.effort') }}</span>
      <NPopover
        v-model:show="showReasoningPicker"
        trigger="click"
        placement="bottom-end"
        raw
        :show-arrow="false"
        :disabled="disabled"
        to=".buddy-app"
      >
        <template #trigger>
          <NButton
            quaternary
            size="small"
            :disabled="disabled"
            :aria-labelledby="`${reasoningLabelId} ${reasoningValueId}`"
            :aria-expanded="showReasoningPicker"
          >
            <span :id="reasoningValueId" class="text-[13px] font-500">{{ reasoningDisplayLabel }}</span>
            <DesktopIcon :component="ChevronDown16Regular" class="ml-2 shrink-0 text-muted" />
          </NButton>
        </template>
        <DesktopReasoningPicker
          :language="language"
          :options="reasoningOptions"
          :selected-effort="selectedReasoning"
          :disabled="disabled"
          @select="onSelectReasoning"
        />
      </NPopover>
    </div>
  </div>
</template>

<style scoped lang="scss">
.buddy-model-picker :deep(.n-button__content) {
  width: 100%;
  min-width: 0;
}
</style>
