import type { LocalChatIpcContext } from './registrar'
import { deliveryRpc } from '../../../shared/delivery/deliveryApi'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'

export function registerDeliveryIpc({ handle, request }: LocalChatIpcContext): void {
  handle(LOCAL_CHAT_IPC_CHANNELS.deliveryListRules, (_event, input) => request(deliveryRpc.listRules, deliveryRpc.listRules.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.deliverySaveRule, (_event, input) => request(deliveryRpc.saveRule, deliveryRpc.saveRule.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.deliveryRemoveRule, (_event, input) => request(deliveryRpc.removeRule, deliveryRpc.removeRule.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.deliveryListDeliveries, (_event, input) => request(deliveryRpc.listDeliveries, deliveryRpc.listDeliveries.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.deliveryRetry, (_event, input) => request(deliveryRpc.retry, deliveryRpc.retry.input.parse(input)))
}
