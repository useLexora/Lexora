import type { LocalChatApi } from '../../shared/localChatApi'
import { ipcRenderer } from 'electron'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { subscribe } from '../subscribe'

export function createDeliveryApi(): Pick<LocalChatApi, 'delivery'> {
  return {
    delivery: Object.freeze<LocalChatApi['delivery']>({
      listRules: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.deliveryListRules, input ?? {}),
      saveRule: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.deliverySaveRule, input),
      removeRule: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.deliveryRemoveRule, input),
      listDeliveries: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.deliveryListDeliveries, input ?? {}),
      retry: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.deliveryRetry, input),
      onChanged: listener => subscribe(LOCAL_CHAT_IPC_CHANNELS.deliveryChanged, listener),
    }),
  }
}
