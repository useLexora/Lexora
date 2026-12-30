import type { DeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelTarget, MessageTargetRef } from '@buddy-shared/messageChannels/messageChannelApi'

export function targetRef({ targetId, bindingId }: MessageTargetRef): MessageTargetRef {
  return { targetId, bindingId }
}

export function sameBinding(a: MessageTargetRef, b: MessageTargetRef) {
  return a.targetId === b.targetId && a.bindingId === b.bindingId
}

/** Keep stale references visible without treating them as authorization for the new binding. */
export function channelBindings(rules: DeliveryRule[], targets: MessageChannelTarget[]) {
  const index = new Map(targets.map(target => [target.targetId, target]))
  return rules.flatMap(rule => rule.targets.flatMap((ref) => {
    const target = index.get(ref.targetId)
    return target ? [{ rule, target, stale: !sameBinding(ref, target) }] : []
  }))
}

export type ChannelBinding = ReturnType<typeof channelBindings>[number]
