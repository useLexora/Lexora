import type { DeliveryService } from '../../../shared/delivery/deliveryApi'
import type { RuntimeRequestRegistrar } from '../rpc/runtimeRequest'
import { deliveryRpc } from '../../../shared/delivery/deliveryApi'
import { parse, registerRuntimeRequest } from '../rpc/runtimeRequest'

export function registerDeliveryRpc(rpc: RuntimeRequestRegistrar, service: DeliveryService): void {
  const { listRules, saveRule, removeRule, listDeliveries, retry } = deliveryRpc
  registerRuntimeRequest(rpc, listRules, async (input, signal) => parse(listRules.response, await service.listRules(input, signal)))
  registerRuntimeRequest(rpc, saveRule, async (input, signal) => parse(saveRule.response, await service.saveRule(input, signal)))
  registerRuntimeRequest(rpc, removeRule, async (input, signal) => parse(removeRule.response, await service.removeRule(input, signal)))
  registerRuntimeRequest(rpc, listDeliveries, async (input, signal) => parse(listDeliveries.response, await service.listDeliveries(input, signal)))
  registerRuntimeRequest(rpc, retry, async (input, signal) => parse(retry.response, await service.retry(input, signal)))
}
