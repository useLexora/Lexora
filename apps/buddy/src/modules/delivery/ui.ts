import { defineAsyncComponent } from 'vue'

export const DesktopDeliveryRuleDialog = defineAsyncComponent(() => import('./widgets/DesktopDeliveryRuleDialog.vue'))
export const DesktopDeliveryHistoryDialog = defineAsyncComponent(() => import('./widgets/DesktopDeliveryHistoryDialog.vue'))
