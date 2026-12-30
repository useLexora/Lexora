import type { MessageChannelPort } from '../../../shared/messageChannels/messageChannelApi'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import { messageChannelHostRpc, messageChannelsChanged } from '../../../shared/messageChannels/messageChannelApi'

export function createMessageChannelPort(peer: Pick<RuntimeRpcPeerContract, 'request' | 'onNotification'>): MessageChannelPort {
  const { resolveTargets, send } = messageChannelHostRpc
  return {
    async resolveTargets(input, signal) {
      const request = resolveTargets.input.parse(input)
      const bindings = new Map(request.targets.map(ref => [ref.targetId, ref.bindingId]))
      const result = resolveTargets.response.safeParse(await peer.request(resolveTargets.method, request, 10_000, signal))
      if (!result.success)
        throw new Error('MESSAGE_CHANNELS_UNAVAILABLE')
      for (const target of result.data) {
        if (bindings.get(target.targetId) !== target.bindingId)
          throw new Error('MESSAGE_CHANNEL_BINDING_MISMATCH')
        bindings.delete(target.targetId)
      }
      return result.data
    },
    async send(input, signal) {
      const request = send.input.safeParse(input)
      if (!request.success)
        return { status: 'failed', code: 'INVALID_MESSAGE' }
      if (signal?.aborted)
        return { status: 'blocked', code: 'DELIVERY_CANCELLED' }
      try {
        return send.response.parse(await peer.request(send.method, request.data, 60_000, signal))
      }
      catch {
        return { status: 'unknown', code: 'DELIVERY_UNKNOWN' }
      }
    },
    subscribeChanged: listener => peer.onNotification((method, params) => {
      if (method === messageChannelsChanged.method && messageChannelsChanged.params.safeParse(params).success)
        listener()
    }),
  }
}
