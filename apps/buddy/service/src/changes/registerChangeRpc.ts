import type { RuntimeRequestRegistrar } from '../rpc/runtimeRequest'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ChangeCaptureService } from './ChangeCaptureService'
import { changesRpc } from '../../../shared/changes/changeApi'
import { BuddyServiceError, registerRuntimeRequest } from '../rpc/runtimeRequest'
import { ChangeCaptureError } from './ChangeCaptureService'

export function registerChangeRpc(options: {
  rpc: RuntimeRequestRegistrar
  service: Pick<ChangeCaptureService, 'getVisibleDetail' | 'getForRuns'>
  conversations: Pick<ConversationRepository, 'findById' | 'listVisibleTreeRunIds'>
}): () => void {
  const get = registerRuntimeRequest(options.rpc, changesRpc.get, async (input) => {
    try {
      return await options.service.getVisibleDetail(input.changeSetId)
    }
    catch (error) {
      if (error instanceof ChangeCaptureError)
        throw new BuddyServiceError('VALIDATION_FAILED')
      throw error
    }
  })
  const overview = registerRuntimeRequest(options.rpc, changesRpc.overview, async (input) => {
    const conversation = options.conversations.findById(input.conversationId)
    if (!conversation || conversation.deletedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const runIds = options.conversations.listVisibleTreeRunIds(input.conversationId, input.branchId)
    const result = await options.service.getForRuns(runIds)
    if (options.conversations.findById(input.conversationId)?.deletedAt !== null)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return result
  })
  return () => {
    get()
    overview()
  }
}
