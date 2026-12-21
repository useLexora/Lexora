<script setup lang="ts">
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ModelCapabilityOverrides } from '@buddy-shared/providers/providerCapabilities'
import type { ModelParameterActions } from './typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NCheckbox } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { classifierSupportsImageInput } from './classifierImageInput'
import DesktopModelSectionHeader from './DesktopModelSectionHeader.vue'

const props = defineProps<{
  actions: ModelParameterActions
  disabled: boolean
  language: BuddyLocale
  model: LocalRuntimeModelOption
  saving: boolean
  show: boolean
}>()
const { t } = useBuddyI18n(() => props.language)
const editing = shallowRef(false)
const submitting = shallowRef(false)
const image = shallowRef(false)
const enabled = computed(() => classifierSupportsImageInput(props.model))
const hasOverride = computed(() => props.model.capabilityOverrides?.image !== undefined)
const locked = computed(() => props.disabled || props.saving || submitting.value)

watch([() => props.show, () => props.model.providerId, () => props.model.modelId], () => {
  editing.value = false
  submitting.value = false
})

function startEditing() {
  image.value = enabled.value
  editing.value = true
}

function nextOverrides(value: boolean | null): ModelCapabilityOverrides | null {
  if (value === null || value === props.model.sourceCapabilities.image)
    return null
  return { image: value }
}

async function persist(overrides: ModelCapabilityOverrides | null) {
  if (submitting.value || locked.value)
    return
  submitting.value = true
  try {
    if (await props.actions.saveCapabilities(overrides))
      editing.value = false
  }
  finally {
    submitting.value = false
  }
}

function save() {
  return persist(nextOverrides(image.value))
}

function restore() {
  return persist(nextOverrides(null))
}
</script>

<template>
  <section class="desktop-classifier-image-panel" data-testid="classifier-image-capability">
    <DesktopModelSectionHeader
      :label="t('desktop.providers.modelCapabilities')"
      :language="language"
      :editing="editing"
      :saving="saving || submitting"
      :disabled="disabled"
      :can-restore="hasOverride"
      @edit="startEditing"
      @cancel="editing = false"
      @save="save"
      @restore="restore"
    />
    <div v-if="editing" class="desktop-classifier-image-panel__body">
      <NCheckbox v-model:checked="image" data-testid="classifier-image-checkbox" size="small" :disabled="locked">
        {{ t('desktop.providers.imageAttachment') }}
      </NCheckbox>
    </div>
    <p v-else class="desktop-classifier-image-panel__body">
      {{ t('desktop.providers.imageAttachment') }} · {{ t(enabled ? 'desktop.providers.capabilityEnabled' : 'desktop.providers.capabilityDisabled') }}
    </p>
  </section>
</template>

<style scoped>
.desktop-classifier-image-panel {
  overflow: hidden;
  border: 1px solid var(--buddy-border-subtle);
  border-radius: 0.65rem;
  background: var(--buddy-surface-base);
}

.desktop-classifier-image-panel__body {
  margin: 0;
  border-top: 1px solid var(--buddy-border-subtle);
  padding: 0.85rem 1rem;
  color: var(--buddy-text-secondary);
  font-size: 0.75rem;
}
</style>
