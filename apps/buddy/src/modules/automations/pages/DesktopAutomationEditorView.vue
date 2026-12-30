<script setup lang="ts">
import { useRouter } from 'vue-router'
import { useAutomationContext } from '@/modules/automations/automationContext'
import DesktopAutomationEditor from '@/modules/automations/widgets/editor/DesktopAutomationEditor.vue'
import { DesktopDeliveryRuleDialog } from '@/modules/delivery/ui'
import { useChatModelCatalog } from '@/modules/models'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useAutomationEditorRoute } from './useAutomationEditorRoute'

const props = defineProps<{
  automationId: string | null
}>()

const router = useRouter()
const { language } = useDesktopUi()
const {
  automations,
  spaces,
  ready,
} = useAutomationContext()
const { automation, error, isLoading, isSaving, mode, save, savedForDelivery } = useAutomationEditorRoute({
  automationId: () => props.automationId,
  automations,
  language,
  onSaved: () => cancel(),
  ready,
})

function cancel(): void {
  void router.replace(desktopRouteLocations.automations('plans'))
}
const { isMutating } = automations
const { models, providers } = useChatModelCatalog()
</script>

<template>
  <DesktopAutomationEditor
    :automation="automation"
    :inert="!!savedForDelivery"
    :busy="isSaving || isMutating"
    :error="error"
    :language="language"
    :loading="isLoading"
    :mode="mode"
    :models="models"
    :preview="automations.preview"
    :providers="providers"
    :spaces="spaces"
    @cancel="cancel"
    @save="save"
  />
  <DesktopDeliveryRuleDialog
    v-if="savedForDelivery" plan-saved :language="language" :label="savedForDelivery.name"
    :subject="{ scope: 'automation', automationId: savedForDelivery.id, automationRevision: savedForDelivery.revision }"
    @close="cancel"
  />
</template>
