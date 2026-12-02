import type { ChatModelCatalog, ModelProvidersStore } from './state/typing'
import { createInjectionState } from '@vueuse/core'

const [useProvideModelsContext, injectModelProviders] = createInjectionState(
  (providers: ModelProvidersStore) => providers,
)

export { useProvideModelsContext }

export function useModelProviders(): ModelProvidersStore {
  const providers = injectModelProviders()
  if (!providers)
    throw new Error('Models context is unavailable')
  return providers
}

export function useChatModelCatalog(): ChatModelCatalog {
  return useModelProviders().chatModelCatalog
}
