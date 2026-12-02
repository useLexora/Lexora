<script setup lang="ts">
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ModelParameterActions } from './typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { providerModelTypeSchema } from '@buddy-shared/providers/providerModelType'
import { NButton, NCard, NModal, NSelect } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopClassifierImagePanel from '@/modules/models/widgets/providers/DesktopClassifierImagePanel.vue'
import DesktopManualModelInfoPanel from '@/modules/models/widgets/providers/DesktopManualModelInfoPanel.vue'
import DesktopModelCapabilitiesPanel from '@/modules/models/widgets/providers/DesktopModelCapabilitiesPanel.vue'
import DesktopModelParametersPanel from '@/modules/models/widgets/providers/DesktopModelParametersPanel.vue'
import DesktopModelThinkingPanel from '@/modules/models/widgets/providers/DesktopModelThinkingPanel.vue'
import { classifierSupportsImageInput } from './classifierImageInput'

const props = defineProps<{
  actions: ModelParameterActions | null
  allowClassifier?: boolean
  onlyClassifier?: boolean
  language: BuddyLocale
  model: LocalRuntimeModelOption | null
  providerName?: string
  saving: boolean
  disabled: boolean
  show: boolean
  pluginManaged?: boolean
}>()
const emit = defineEmits<{
  'update:show': [show: boolean]
  'managePlugin': []
}>()
const { t } = useBuddyI18n(() => props.language)
const typeOptions = computed(() => {
  if (props.onlyClassifier) {
    return [
      { value: 'auto', label: `${t('desktop.providers.modelTypeAutomatic')} · ${t(`desktop.providers.modelTypes.${props.model?.sourceType ?? 'classifier'}`)}` },
      { value: 'classifier', label: t('desktop.providers.modelTypes.classifier') },
    ]
  }
  const types = ['chat', 'transcription', 'speech', 'image-generation'] as const
  const includeClassifier = Boolean(props.allowClassifier || props.model?.sourceType === 'classifier' || props.model?.type === 'classifier')
  return [
    { value: 'auto', label: `${t('desktop.providers.modelTypeAutomatic')} · ${t(`desktop.providers.modelTypes.${props.model?.sourceType ?? 'chat'}`)}` },
    ...(includeClassifier ? [...types, 'classifier' as const] : types).map(value => ({ value, label: t(`desktop.providers.modelTypes.${value}`) })),
  ]
})
const classifierInputSummary = computed(() => {
  const model = props.model
  if (!model || model.type !== 'classifier')
    return ''
  const inputs = [t('desktop.providers.classifierInputText')]
  if (classifierSupportsImageInput(model))
    inputs.push(t('desktop.providers.classifierInputImage'))
  return inputs.join(props.language === 'en-US' ? ', ' : '、')
})
const classifierAvailability = computed(() => (
  props.model?.available ? t('provider.status.available') : t('provider.status.unavailable')
))
function saveType(value: string) {
  return props.actions?.saveType(value === 'auto' ? null : providerModelTypeSchema.parse(value))
}
const modelSourceSummary = computed(() => (
  props.model ? t(`desktop.providers.modelSourceSummary.${props.model.source}`) : ''
))
</script>

<template>
  <NModal :show="show" @update:show="emit('update:show', $event)">
    <NCard
      v-if="model && actions"
      class="desktop-model-detail-dialog"
      closable
      content-style="min-height: 0; overflow: auto;"
      :style="{ width: 'min(40rem, calc(100vw - 2rem))' }"
      @close="emit('update:show', false)"
    >
      <template #header>
        <div class="desktop-model-detail-dialog__title grid min-w-0 gap-[0.12rem]">
          <strong>{{ model.displayName }}</strong>
          <span>{{ providerName ? `${providerName} · ` : '' }}{{ model.modelId }} · {{ modelSourceSummary }}</span>
        </div>
      </template>

      <div class="grid gap-[0.85rem]">
        <label v-if="!pluginManaged" class="grid gap-2">
          <span>{{ t('desktop.providers.modelType') }}</span>
          <NSelect :value="model.typeOverride ?? 'auto'" :options="typeOptions" :disabled="saving || disabled" @update:value="saveType" />
        </label>
        <section v-if="model.type === 'classifier'" class="desktop-model-detail-dialog__classifier" data-testid="classifier-model-info">
          <p>{{ t('desktop.providers.classifierDescription') }}</p>
          <p>{{ t('desktop.providers.classifierInputs', { inputs: classifierInputSummary }) }}</p>
          <p>{{ t('desktop.providers.classifierAvailability', { status: classifierAvailability }) }}</p>
        </section>
        <DesktopClassifierImagePanel
          v-if="model.type === 'classifier'"
          :actions="actions"
          :disabled="disabled"
          :language="language"
          :model="model"
          :saving="saving"
          :show="show"
        />
        <DesktopManualModelInfoPanel
          v-if="model.source === 'manual' && model.type === 'chat'"
          :actions="actions"
          :language="language"
          :saving="saving"
          :model="model"
          :show="show"
        />
        <DesktopModelCapabilitiesPanel
          v-if="model.type === 'chat'"
          :model="model"
          :actions="actions"
          :language="language"
          :saving="saving"
          :disabled="disabled"
          :show="show"
        />
        <DesktopModelThinkingPanel
          v-if="model.type === 'chat' && !pluginManaged"
          :actions="actions"
          :language="language"
          :saving="saving"
          :model="model"
          :disabled="disabled"
          :show="show"
        />
        <DesktopModelParametersPanel
          v-if="model.type === 'chat' && !pluginManaged"
          :model="model"
          :actions="actions"
          :language="language"
          :saving="saving"
          :show="show"
        />
        <div v-if="pluginManaged">
          <NButton size="small" @click="emit('managePlugin')">
            {{ t('desktop.providers.pluginModelSettings') }}
          </NButton>
        </div>
      </div>
    </NCard>
  </NModal>
</template>

<style scoped lang="scss">
.desktop-model-detail-dialog {
  max-height: min(42rem, calc(100dvh - 3rem));
  overflow: hidden;
}

.desktop-model-detail-dialog__title strong,
.desktop-model-detail-dialog__title span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desktop-model-detail-dialog__title span {
  color: var(--buddy-text-secondary);
  font-size: 0.68rem;
  font-weight: 400;
}
.desktop-model-detail-dialog__classifier {
  display: grid;
  gap: 0.35rem;
  border: 1px solid var(--buddy-border-subtle);
  border-radius: 0.65rem;
  background: var(--buddy-surface-base);
  padding: 0.85rem 1rem;
}

.desktop-model-detail-dialog__classifier p {
  margin: 0;
  color: var(--buddy-text-secondary);
  font-size: 0.75rem;
  line-height: 1.5;
}
</style>
