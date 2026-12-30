import type { z } from 'zod'
import type { LocalChatIpcContext } from './registrar'
import { messageChannelRequests } from '../../../shared/messageChannels/messageChannelApi'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'

export function registerMessageChannelsIpc({ handle, options }: LocalChatIpcContext): void {
  const host = options.messageChannels
  if (!host)
    return

  // Credentials, verification codes and QR sessions never traverse the Core request gateway.
  function local<Input, Output>(
    channel: string,
    contract: { input: z.ZodType<Input>, response: z.ZodType<Output> },
    run: (input: Input) => Promise<Output>,
  ) {
    handle(channel, async (_event, input) => contract.response.parse(await run(contract.input.parse(input))))
  }

  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsList, messageChannelRequests.list, () => host.list())
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSaveConnection, messageChannelRequests.saveConnection, input => host.saveConnection(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSetEnabled, messageChannelRequests.setEnabled, input => host.setEnabled(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsRemoveConnection, messageChannelRequests.removeConnection, input => host.removeConnection(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSaveTarget, messageChannelRequests.saveTarget, input => host.saveTarget(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsRemoveTarget, messageChannelRequests.removeTarget, input => host.removeTarget(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsTest, messageChannelRequests.test, input => host.test(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsBeginLogin, messageChannelRequests.beginLogin, input => host.beginLogin(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsPollLogin, messageChannelRequests.pollLogin, input => host.pollLogin(input))
  local(LOCAL_CHAT_IPC_CHANNELS.messageChannelsCancelLogin, messageChannelRequests.cancelLogin, input => host.cancelLogin(input))
}
