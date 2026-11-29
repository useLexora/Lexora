<script setup lang="ts">
import type { LocalBuddy } from '@buddy-shared/buddies/buddyApi'
import type { BuddySettings } from '@buddy-shared/buddies/buddySettings'
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { PinnedModelRef } from '@/modules/models'
import { computed } from 'vue'
import { DesktopModelSelectionFields } from '@/modules/models/ui'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { buddyLabels } from '../buddyLabels'
import { applyBuddyModelSelection } from '../model/buddyModelSelection'

const props = defineProps<{
  kind: LocalBuddy['kind']
  models: readonly LocalRuntimeModelOption[]
  providers?: readonly LocalProvider[]
  disabled: boolean
}>()
const model = defineModel<BuddySettings['model']>({ required: true })
const { language } = useDesktopUi()
const labels = computed(() => buddyLabels(language.value))
const emptyLabel = computed(() => props.kind === 'npc' ? labels.value.npcModelDefault : labels.value.actorModelDefault)
const selection = computed<PinnedModelRef | null>({
  get() {
    if (!model.value)
      return null
    return {
      providerId: model.value.providerId,
      modelId: model.value.modelId,
      reasoning: model.value.reasoning,
    }
  },
  set(next) {
    model.value = applyBuddyModelSelection(model.value, next)
  },
})
</script>

<template>
  <DesktopModelSelectionFields
    v-model="selection"
    :disabled="disabled"
    :empty-label="emptyLabel"
    :language="language"
    :model-label="labels.preferredModel"
    :models="models"
    :providers="providers"
  />
</template>
