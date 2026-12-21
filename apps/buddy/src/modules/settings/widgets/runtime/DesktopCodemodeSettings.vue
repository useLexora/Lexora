<script setup lang="ts">
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { CodemodeMode, CodemodeWorkerLimit, RuntimePreferences } from '@buddy-shared/runtime/runtimePreferences'
import type { ApplicationSettingsProps } from '../app/typing'
import type { ModelPickerOption } from '@/modules/models/ui'
import { DEFAULT_CODEMODE_MODEL_CONCURRENCY, DEFAULT_CODEMODE_WORKER_LIMIT, MAX_CODEMODE_MODEL_CONCURRENCY } from '@buddy-shared/runtime/runtimePreferences'
import { NInputNumber, useMessage } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { classifierSupportsImageInput } from '@/modules/models'
import DesktopRiskConfirmationDialog from '@/shared/ui/confirmation/DesktopRiskConfirmationDialog.vue'
import DesktopSegmentedControl from '@/shared/ui/segmented-control/DesktopSegmentedControl.vue'
import { useSettingMutation } from '../../state/useSettingMutation'
import DesktopPluginModelSetting from '../plugins/DesktopPluginModelSetting.vue'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

type Field = 'codemode' | 'codemodeWorkerLimit' | 'codemodeOverflow' | 'codemodeClassifierModel' | 'codemodeTextModel' | 'codemodeModelConcurrency'
type LimitMode = 'limited' | 'unlimited'
type ModelReference = Pick<LocalRuntimeModelOption, 'providerId' | 'modelId'>
const props = defineProps<ApplicationSettingsProps>()

const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const { pending, save } = useSettingMutation<Field>(patch => props.updateSettings(patch), () => message.error(t('desktop.settings.saveFailed')))
const confirming = shallowRef(false)
const pendingLimit = shallowRef<CodemodeWorkerLimit | null>(null)
const limit = computed(() => pendingLimit.value ?? props.config?.runtime.codemodeWorkerLimit ?? DEFAULT_CODEMODE_WORKER_LIMIT)
const limitMode = computed<LimitMode>(() => limit.value === 'unlimited' ? 'unlimited' : 'limited')
const count = computed(() => typeof limit.value === 'number' ? limit.value : DEFAULT_CODEMODE_WORKER_LIMIT)
const limitModes = computed(() => [
  { label: t('desktop.settings.runtime.codemodeLimited'), value: 'limited' as const },
  { label: t('desktop.settings.runtime.codemodeUnlimited'), value: 'unlimited' as const },
])
const codemodeOptions = computed(() => [
  { label: t('desktop.settings.runtime.codemodeOff'), value: 'off' as const },
  { label: t('desktop.settings.runtime.codemodeOn'), value: 'on' as const },
  { label: t('desktop.settings.runtime.codemodeOnly'), value: 'only' as const },
])
const description = computed(() => {
  const descriptions = {
    off: 'desktop.settings.runtime.codemodeOffDescription',
    on: 'desktop.settings.runtime.codemodeOnDescription',
    only: 'desktop.settings.runtime.codemodeOnlyDescription',
  } as const
  return `${t(descriptions[props.config?.runtime.codemode ?? 'on'])} ${t('desktop.settings.runtime.codemodeApplyNextRun')}`
})
const overflowModes = computed(() => [
  { label: t('desktop.settings.runtime.codemodeWait'), value: 'wait' as const },
  { label: t('desktop.settings.runtime.codemodeReject'), value: 'reject' as const },
])
const confirmation = computed(() => ({
  title: t('desktop.settings.runtime.codemodeUnlimitedTitle'),
  description: t('desktop.settings.runtime.codemodeUnlimitedDescription'),
  acknowledgement: t('desktop.settings.runtime.codemodeUnlimitedAcknowledgement'),
  confirmLabel: t('desktop.settings.runtime.codemodeUnlimitedConfirm'),
  cancelLabel: t('common.cancel'),
}))

async function updateLimit(value: CodemodeWorkerLimit) {
  if (pending.value.has('codemodeWorkerLimit') || value === props.config?.runtime.codemodeWorkerLimit)
    return
  pendingLimit.value = value
  try {
    await save('codemodeWorkerLimit', { runtime: { codemodeWorkerLimit: value } })
  }
  finally {
    pendingLimit.value = null
  }
}

function updateMode(value: LimitMode) {
  if (value === limitMode.value || pending.value.has('codemodeWorkerLimit'))
    return
  if (value === 'unlimited')
    confirming.value = true
  else
    void updateLimit(DEFAULT_CODEMODE_WORKER_LIMIT)
}

function updateCount(value: number | null) {
  if (value !== null)
    void updateLimit(value)
}

function updateOverflow(value: RuntimePreferences['codemodeOverflow']) {
  void save('codemodeOverflow', { runtime: { codemodeOverflow: value } })
}

function updateCodemode(value: CodemodeMode) {
  void save('codemode', { runtime: { codemode: value } })
}

const catalogProviders = computed(() => props.providerSettings?.providers.value ?? [])
const catalogLoading = computed(() => props.providerSettings?.isLoadingModelCatalog.value === true)
const catalogError = computed(() => Boolean(props.providerSettings?.modelProviderError?.value))
const catalogReady = computed(() => {
  const settings = props.providerSettings
  return Boolean(settings && !settings.isLoadingModelCatalog.value && !catalogError.value)
})

const configuredClassifier = computed(() => props.config?.runtime.codemodeClassifierModel ?? null)
const classifierDisabled = computed(() => !props.providerSettings || catalogLoading.value || catalogError.value || pending.value.has('codemodeClassifierModel'))
// `models` only exposes chat models. Classifier candidates live on the full registered catalog.
const availableClassifiers = computed(() => {
  const settings = props.providerSettings
  if (!settings || catalogError.value)
    return []
  const providers = new Map(settings.providers.value.map(provider => [provider.id, provider]))
  return settings.registeredModels.value.filter((model) => {
    const provider = providers.get(model.providerId)
    return Boolean(provider?.enabled && provider.status === 'available' && model.type === 'classifier' && model.enabled && model.available)
  })
})
const classifierPickerModels = computed<ModelPickerOption[]>(() => availableClassifiers.value.map(model => ({
  providerId: model.providerId,
  modelId: model.modelId,
  displayName: classifierSupportsImageInput(model)
    ? `${model.displayName} · ${t('desktop.settings.runtime.codemodeClassifierModelImageSupport')}`
    : model.displayName,
})))
const classifierUnavailable = computed(() => {
  const configured = configuredClassifier.value
  if (!configured || !catalogReady.value)
    return false
  return !availableClassifiers.value.some(model => model.providerId === configured.providerId && model.modelId === configured.modelId)
})
const classifierEmpty = computed(() => catalogReady.value && availableClassifiers.value.length === 0)

function updateClassifierModel(value: ModelReference | null) {
  if (pending.value.has('codemodeClassifierModel'))
    return
  if (!value) {
    if (configuredClassifier.value === null)
      return
    void save('codemodeClassifierModel', { runtime: { codemodeClassifierModel: null } })
    return
  }
  const chosen = availableClassifiers.value.find(model => model.providerId === value.providerId && model.modelId === value.modelId)
  if (!chosen)
    return
  const current = configuredClassifier.value
  if (current?.providerId === value.providerId && current.modelId === value.modelId)
    return
  void save('codemodeClassifierModel', {
    runtime: { codemodeClassifierModel: { providerId: value.providerId, modelId: value.modelId } },
  })
}

const configuredTextModel = computed(() => props.config?.runtime.codemodeTextModel ?? null)
const textModelDisabled = computed(() => !props.providerSettings || catalogLoading.value || catalogError.value || pending.value.has('codemodeTextModel'))
const availableTextModels = computed(() => {
  const settings = props.providerSettings
  if (!settings || catalogError.value)
    return []
  const providers = new Map(settings.providers.value.map(provider => [provider.id, provider]))
  return settings.registeredModels.value.filter((model) => {
    const provider = providers.get(model.providerId)
    return Boolean(provider?.enabled && provider.status === 'available' && model.type === 'chat' && model.enabled && model.available)
  })
})
const textModelUnavailable = computed(() => {
  const configured = configuredTextModel.value
  if (!configured || !catalogReady.value)
    return false
  return !availableTextModels.value.some(model => model.providerId === configured.providerId && model.modelId === configured.modelId)
})
const textModelEmpty = computed(() => catalogReady.value && availableTextModels.value.length === 0)

function updateTextModel(value: ModelReference | null) {
  if (pending.value.has('codemodeTextModel'))
    return
  if (!value) {
    if (configuredTextModel.value === null)
      return
    void save('codemodeTextModel', { runtime: { codemodeTextModel: null } })
    return
  }
  const chosen = availableTextModels.value.find(model => model.providerId === value.providerId && model.modelId === value.modelId)
  if (!chosen)
    return
  const current = configuredTextModel.value
  if (current?.providerId === value.providerId && current.modelId === value.modelId)
    return
  void save('codemodeTextModel', {
    runtime: { codemodeTextModel: { providerId: value.providerId, modelId: value.modelId } },
  })
}

const hasCodemodeModel = computed(() => configuredClassifier.value !== null || configuredTextModel.value !== null)
const modelConcurrency = computed(() => props.config?.runtime.codemodeModelConcurrency ?? DEFAULT_CODEMODE_MODEL_CONCURRENCY)

function updateModelConcurrency(value: number | null) {
  if (value === null || pending.value.has('codemodeModelConcurrency'))
    return
  const next = Math.min(MAX_CODEMODE_MODEL_CONCURRENCY, Math.max(1, Math.floor(value)))
  if (next === props.config?.runtime.codemodeModelConcurrency)
    return
  void save('codemodeModelConcurrency', { runtime: { codemodeModelConcurrency: next } })
}
</script>

<template>
  <template v-if="config">
    <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.settings.runtime.codemode')" :description="description" toggle data-testid="codemode-setting">
      <DesktopSegmentedControl v-bind="controlAttrs" :model-value="config.runtime.codemode" :options="codemodeOptions" :disabled="pending.has('codemode')" @update:model-value="updateCodemode" />
    </DesktopSettingRow>
    <template v-if="config.runtime.codemode !== 'off'">
      <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.settings.runtime.codemodeConcurrency')" :description="t('desktop.settings.runtime.codemodeConcurrencyDescription')" toggle data-testid="codemode-concurrency-setting">
        <DesktopSegmentedControl v-bind="controlAttrs" :model-value="limitMode" :options="limitModes" :disabled="pending.has('codemodeWorkerLimit')" @update:model-value="updateMode" />
      </DesktopSettingRow>
      <DesktopSettingRow v-if="limitMode === 'limited'" v-slot="{ controlAttrs }" :label="t('desktop.settings.runtime.codemodeWorkerLimit')" :description="t('desktop.settings.runtime.codemodeWorkerLimitDescription')" toggle data-testid="codemode-worker-limit-setting">
        <NInputNumber v-bind="controlAttrs" class="w-32" :value="count" :min="1" :max="Number.MAX_SAFE_INTEGER" :precision="0" :update-value-on-input="false" :disabled="pending.has('codemodeWorkerLimit')" @update:value="updateCount" />
      </DesktopSettingRow>
      <DesktopSettingRow v-if="limitMode === 'limited'" v-slot="{ controlAttrs }" :label="t('desktop.settings.runtime.codemodeOverflow')" :description="t('desktop.settings.runtime.codemodeOverflowDescription')" toggle data-testid="codemode-overflow-setting">
        <DesktopSegmentedControl v-bind="controlAttrs" :model-value="config.runtime.codemodeOverflow" :options="overflowModes" :disabled="pending.has('codemodeOverflow')" @update:model-value="updateOverflow" />
      </DesktopSettingRow>
      <DesktopSettingRow data-testid="codemode-classifier-model-setting" :label="t('desktop.settings.runtime.codemodeClassifierModel')" :description="t('desktop.settings.runtime.codemodeClassifierModelDescription')">
        <template #default="{ labelId, controlAttrs }">
          <DesktopPluginModelSetting
            :value="configuredClassifier"
            :models="classifierPickerModels"
            :providers="catalogProviders"
            :language="language"
            :disabled="classifierDisabled"
            :loading="catalogLoading"
            :unavailable="classifierUnavailable"
            :label-id="labelId"
            :aria-describedby="controlAttrs['aria-describedby']"
            :placeholder="t('desktop.settings.runtime.codemodeClassifierModelPlaceholder')"
            :empty-text="t('desktop.settings.runtime.codemodeClassifierModelEmpty')"
            @change="updateClassifierModel"
          />
        </template>
        <template #hint>
          <p v-if="classifierUnavailable" class="desktop-codemode-classifier__notice" data-testid="codemode-classifier-unavailable" role="status">
            {{ t('desktop.settings.runtime.codemodeClassifierModelUnavailable') }}
          </p>
          <p v-if="classifierEmpty" class="desktop-codemode-classifier__empty" data-testid="codemode-classifier-empty">
            {{ t('desktop.settings.runtime.codemodeClassifierModelEmpty') }}
          </p>
        </template>
      </DesktopSettingRow>
      <DesktopSettingRow data-testid="codemode-text-model-setting" :label="t('desktop.settings.runtime.codemodeTextModel')" :description="t('desktop.settings.runtime.codemodeTextModelDescription')">
        <template #default="{ labelId, controlAttrs }">
          <DesktopPluginModelSetting
            :value="configuredTextModel"
            :models="availableTextModels"
            :providers="catalogProviders"
            :language="language"
            :disabled="textModelDisabled"
            :loading="catalogLoading"
            :unavailable="textModelUnavailable"
            :label-id="labelId"
            :aria-describedby="controlAttrs['aria-describedby']"
            :placeholder="t('desktop.settings.runtime.codemodeTextModelPlaceholder')"
            :empty-text="t('desktop.settings.runtime.codemodeTextModelEmpty')"
            @change="updateTextModel"
          />
        </template>
        <template #hint>
          <p v-if="textModelUnavailable" class="desktop-codemode-text__notice" data-testid="codemode-text-unavailable" role="status">
            {{ t('desktop.settings.runtime.codemodeTextModelUnavailable') }}
          </p>
          <p v-if="textModelEmpty" class="desktop-codemode-text__empty" data-testid="codemode-text-empty">
            {{ t('desktop.settings.runtime.codemodeTextModelEmpty') }}
          </p>
        </template>
      </DesktopSettingRow>
      <DesktopSettingRow v-if="hasCodemodeModel" v-slot="{ controlAttrs }" :label="t('desktop.settings.runtime.codemodeModelConcurrency')" :description="t('desktop.settings.runtime.codemodeModelConcurrencyDescription')" toggle data-testid="codemode-model-concurrency-setting">
        <NInputNumber v-bind="controlAttrs" class="w-32" :value="modelConcurrency" :min="1" :max="MAX_CODEMODE_MODEL_CONCURRENCY" :precision="0" :update-value-on-input="false" :disabled="pending.has('codemodeModelConcurrency')" @update:value="updateModelConcurrency" />
      </DesktopSettingRow>
    </template>
    <DesktopRiskConfirmationDialog v-model:show="confirming" class="desktop-codemode-confirmation" :text="confirmation" @confirm="updateLimit('unlimited')" />
  </template>
</template>

<style scoped>
.desktop-codemode-classifier__notice,
.desktop-codemode-classifier__empty,
.desktop-codemode-text__notice,
.desktop-codemode-text__empty {
  margin: 0.15rem 0 0;
  font-size: 0.7rem;
  line-height: 1.5;
}

.desktop-codemode-classifier__notice,
.desktop-codemode-text__notice {
  color: var(--buddy-status-warning-text);
}

.desktop-codemode-classifier__empty,
.desktop-codemode-text__empty {
  color: var(--buddy-text-secondary);
}
</style>
