import type { MessageChannelPort, MessageSendReceipt } from '../../../shared/messageChannels/messageChannelApi'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import { messageChannelHostRpc } from '../../../shared/messageChannels/messageChannelApi'

export function registerMessageChannelHostRpc(
  peer: Pick<RuntimeRpcPeerContract, 'onRequest'>,
  getHost: () => Pick<MessageChannelPort, 'resolveTargets' | 'send'> | null,
) {
  const { resolveTargets, send } = messageChannelHostRpc
  const stopResolve = peer.onRequest(resolveTargets.method, async (raw, signal) => {
    const input = resolveTargets.input.safeParse(raw)
    const host = getHost()
    if (!input.success || !host || signal?.aborted)
      throw new Error('MESSAGE_CHANNELS_UNAVAILABLE')
    try {
      return resolveTargets.response.parse(await host.resolveTargets(input.data, signal))
    }
    catch {
      // An unavailable snapshot is not evidence of revocation.
      throw new Error('MESSAGE_CHANNELS_UNAVAILABLE')
    }
  })
  const stopSend = peer.onRequest(send.method, async (raw, signal): Promise<MessageSendReceipt> => {
    const input = send.input.safeParse(raw)
    if (!input.success)
      return { status: 'failed', code: 'INVALID_MESSAGE' }
    const host = getHost()
    if (!host || signal?.aborted)
      return { status: 'blocked', code: 'MESSAGE_CHANNELS_UNAVAILABLE' }
    try {
      return send.response.parse(await host.send(input.data, signal))
    }
    catch {
      // Once dispatched, an exception or malformed receipt cannot prove the message was not sent.
      return { status: 'unknown', code: 'DELIVERY_UNKNOWN' }
    }
  })
  return () => {
    stopSend()
    stopResolve()
  }
}
