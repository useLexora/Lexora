import type { DeliveryContent, DeliveryRule, DeliveryTrigger, SaveDeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelSnapshot, MessageTargetRef } from '@buddy-shared/messageChannels/messageChannelApi'

export type DeliverySubject
  = | { scope: 'global' }
    | { scope: 'run', runId: string }
    | { scope: 'automation', automationId: string, automationRevision: number }

export function matchesSubject(rule: DeliveryRule, subject: DeliverySubject) {
  switch (subject.scope) {
    case 'global': return rule.scope === 'global'
    case 'run': return rule.scope === 'run' && rule.runId === subject.runId
    case 'automation': return rule.scope === 'automation' && rule.automationId === subject.automationId
  }
}

export function targetKey(target: MessageTargetRef) {
  return JSON.stringify([target.targetId, target.bindingId])
}

export function deliveryTargets(snapshot: MessageChannelSnapshot | null) {
  const connections = new Map(snapshot?.connections.map(item => [item.connectionId, item]))
  return (snapshot?.targets ?? []).map(({ connectionId, name, targetId, bindingId }) => {
    const connection = connections.get(connectionId)
    const ref = { targetId, bindingId }
    return {
      key: targetKey(ref),
      ref,
      label: [connection?.name, connection?.account, name].filter(Boolean).join(' · '),
      available: connection?.enabled === true && connection.status === 'ready',
      weixin: connection?.protocol === 'weixin-ilink',
    }
  })
}

export type DeliveryTarget = ReturnType<typeof deliveryTargets>[number]

export function deliveryRuleState(rule: DeliveryRule | undefined, subject: DeliverySubject, targets: readonly DeliveryTarget[]): 'off' | 'enabled' | 'stale' | 'unavailable' {
  if (!rule)
    return 'off'
  if (rule.scope === 'automation' && subject.scope === 'automation' && rule.automationRevision !== subject.automationRevision)
    return 'stale'
  if (rule.targets.some(ref => !targets.some(item => item.available && item.key === targetKey(ref))))
    return 'unavailable'
  return rule.enabled ? 'enabled' : 'off'
}

export function buildRuleRequest(
  subject: DeliverySubject,
  trigger: DeliveryTrigger,
  rule: DeliveryRule | undefined,
  selected: readonly DeliveryTarget[],
  content: DeliveryContent,
  includeManual: boolean,
): SaveDeliveryRule | null {
  if (rule && (!matchesSubject(rule, subject) || rule.trigger !== trigger))
    return null
  if (selected.length === 0 || selected.length > 16 || selected.some(item => !item.available))
    return null
  const base = {
    ...rule ? { ruleId: rule.ruleId, expectedRevision: rule.revision } : { expectedRevision: null },
    enabled: true,
    targets: selected.map(({ ref }) => ({ targetId: ref.targetId, bindingId: ref.bindingId })),
  }
  if (subject.scope === 'global')
    return { ...base, scope: 'global', content: 'status', trigger }
  if (trigger === 'approval')
    return null
  const terminal = { ...base, trigger, content: trigger === 'completed' ? content : 'status' as const }
  return subject.scope === 'automation'
    ? { ...terminal, scope: subject.scope, automationId: subject.automationId, automationRevision: subject.automationRevision, includeManual }
    : { ...terminal, scope: subject.scope, runId: subject.runId }
}
