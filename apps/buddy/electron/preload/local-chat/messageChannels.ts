import type { LocalChatApi } from '../../shared/localChatApi'
import { ipcRenderer } from 'electron'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { subscribe } from '../subscribe'

export function createMessageChannelsApi(): Pick<LocalChatApi, 'messageChannels'> {
  return {
    messageChannels: Object.freeze<LocalChatApi['messageChannels']>({
      list: () => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsList, {}),
      saveConnection: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSaveConnection, input),
      setEnabled: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSetEnabled, input),
      removeConnection: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsRemoveConnection, input),
      saveTarget: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsSaveTarget, input),
      removeTarget: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsRemoveTarget, input),
      test: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsTest, input),
      beginLogin: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsBeginLogin, input),
      pollLogin: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsPollLogin, input),
      cancelLogin: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.messageChannelsCancelLogin, input),
      onChanged: listener => subscribe(LOCAL_CHAT_IPC_CHANNELS.messageChannelsChanged, () => listener()),
    }),
  }
}
