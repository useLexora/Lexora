import type { DeliveryRule, ListDeliveryRules } from '@buddy-shared/delivery/deliveryApi'
import type { DeliverySubject } from '../model/deliveryRules'
import { computed } from 'vue'
import { deliveryRuleState, deliveryTargets } from '../model/deliveryRules'
import { useDeliveryResource } from './useDeliveryResource'

export function useDeliveryRules(query: ListDeliveryRules) {
  const summary = query.scope === 'automation' && !query.automationId
  return useDeliveryResource(
    'rules',
    delivery => delivery.listRules(query),
    // A channel read failure must not prevent revocation of a saved rule.
    (rules, snapshot) => ({ rules, targets: deliveryTargets(snapshot), channelsFailed: snapshot === null && (!summary || rules.length > 0) }),
    summary ? rules => rules.length > 0 : undefined,
  )
}

export function useAutomationDeliverySummary() {
  const { data, failed } = useDeliveryRules({ scope: 'automation' })
  const byPlan = computed(() => {
    const result = new Map<string, DeliveryRule[]>()
    for (const rule of data.value?.rules ?? []) {
      if (rule.scope !== 'automation')
        continue
      const plans = result.get(rule.automationId) ?? []
      plans.push(rule)
      result.set(rule.automationId, plans)
    }
    return result
  })
  return (id: string, revision: number) => {
    if (failed.value || data.value?.channelsFailed)
      return 'unknown' as const
    const subject: DeliverySubject = { scope: 'automation', automationId: id, automationRevision: revision }
    const states = byPlan.value.get(id)?.map(rule => deliveryRuleState(rule, subject, data.value?.targets ?? []))
    return states?.find(state => state === 'stale' || state === 'unavailable') ?? states?.find(state => state === 'enabled')
  }
}
