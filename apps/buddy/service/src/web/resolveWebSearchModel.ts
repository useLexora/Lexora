import type { Api, Model } from '@earendil-works/pi-ai'
import type { WebSearchModelSelection } from '../../../shared/network/webProtocol'
import type { ProviderExecutionModelResolver } from '../providers/ProviderExecutionModelResolver'

export async function resolveWebSearchModel(
  models: Pick<ProviderExecutionModelResolver, 'resolveAvailable'>,
  { providerId, modelId }: WebSearchModelSelection,
): Promise<Model<Api> | undefined> {
  try {
    const model = await models.resolveAvailable({ providerId, modelId, contextWindow: null, maxTokens: null })
    return model.provider === providerId && model.id === modelId ? model : undefined
  }
  catch {
    return undefined
  }
}
