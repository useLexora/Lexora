<script setup lang="ts">
import type { WebSearchModelSelection } from '@buddy-shared/network/webProtocol'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { modelKey, useChatModelCatalog } from '@/modules/models'
import { DesktopModelSelect } from '@/modules/models/ui'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'

const props = defineProps<{
  selection?: WebSearchModelSelection
  language: BuddyLocale
  disabled: boolean
}>()
const emit = defineEmits<{ change: [model: WebSearchModelSelection | undefined] }>()
const { t } = useBuddyI18n(() => props.language)
const { models, providers } = useChatModelCatalog()
const selected = computed(() => props.selection ? [modelKey(props.selection)] : [])
const unavailable = computed(() => {
  const { selection } = props
  return selection && !models.value.some(model => model.providerId === selection.providerId && model.modelId === selection.modelId)
})
const options = computed(() => unavailable.value && props.selection
  ? [...models.value, { ...props.selection, displayName: props.selection.modelId, disabled: true }]
  : models.value)

function change(ids: string[]) {
  if (props.disabled)
    return
  if (!ids.length) {
    emit('change', undefined)
    return
  }
  const model = models.value.find(model => modelKey(model) === ids[0])
  if (model)
    emit('change', { providerId: model.providerId, modelId: model.modelId })
}
</script>

<template>
  <DesktopSettingsGroup>
    <DesktopSettingRow
      v-slot="{ controlAttrs }"
      :label="t('desktop.web.searchModel')"
      :description="t('desktop.web.searchModelDescription')"
      :error="unavailable ? t('desktop.web.searchModelUnavailable') : null"
    >
      <DesktopModelSelect
        v-bind="controlAttrs"
        :model-value="selected"
        :models="options"
        :providers="providers"
        :language="language"
        :disabled="disabled"
        :placeholder="t('desktop.web.followCurrentModel')"
        @update:model-value="change"
      />
    </DesktopSettingRow>
  </DesktopSettingsGroup>
</template>
