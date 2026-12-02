import type { ClassifierModel } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ProviderRequestHeaders } from './ProviderRequestHeaders'
import type { ProviderModelRuntime } from './ProviderService'
import { createProvider } from '@earendil-works/pi-ai'
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy'
import { withProviderRequestContext } from './withProviderRequestContext'
import { withProviderRequestHeaders } from './withProviderRequestHeaders'
import { withProviderStream } from './withProviderStream'

export function createProviderModelRuntime(runtime: ModelRuntime, headers: ProviderRequestHeaders, record?: ApplicationDiagnosticReporter): ProviderModelRuntime {
  const refresh = runtime.refresh.bind(runtime)
  let refreshing = Promise.resolve()
  // Pi registration also starts refreshes; serialize them with explicit cache restoration and discovery.
  runtime.refresh = (options) => {
    const result = refreshing.then(() => refresh(options))
    refreshing = result.then(() => {}, () => {})
    return result
  }
  return {
    drainRefreshes: () => refreshing,
    getModels: runtime.getModels.bind(runtime),
    getAllModels: runtime.getAllModels.bind(runtime),
    getModelOfType: runtime.getModelOfType.bind(runtime),
    getProvider: runtime.getProvider.bind(runtime),
    getProviders: runtime.getProviders.bind(runtime),
    getAvailable: runtime.getAvailable.bind(runtime),
    getAllAvailable: runtime.getAllAvailable.bind(runtime),
    login: runtime.login.bind(runtime),
    logout: runtime.logout.bind(runtime),
    refresh: runtime.refresh.bind(runtime),
    unregisterProvider: runtime.unregisterProvider.bind(runtime),
    registerNativeProvider: provider => runtime.registerNativeProvider(withProviderRequestHeaders(withProviderStream(provider, record), headers)),
    registerProvider: (id, { authentication, classifierModels, ...config }) => {
      if (config.api === 'typesafe-system-one') {
        const displayName = config.name || id
        const native = createProvider({
          id,
          name: displayName,
          baseUrl: config.baseUrl,
          auth: {
            apiKey: {
              name: `${displayName} API key`,
              login: async (interaction) => {
                interaction.signal.throwIfAborted()
                const key = await interaction.prompt({ type: 'secret', message: `Enter ${displayName} API key` })
                interaction.signal.throwIfAborted()
                return { type: 'api_key', key }
              },
              resolve: async ({ credential, signal }) => {
                signal.throwIfAborted()
                return credential?.key
                  ? { auth: { apiKey: credential.key }, env: credential.env, source: 'stored credential' }
                  : undefined
              },
            },
          },
          models: (classifierModels ?? []) as ClassifierModel<'typesafe-system-one'>[],
          classifiers: {
            'typesafe-system-one': typesafeSystemOneApi(),
          },
        })
        runtime.registerNativeProvider(withProviderRequestHeaders(withProviderStream(withProviderRequestContext(native), record), headers, authentication))
        return
      }
      runtime.registerProvider(id, config)
      const provider = runtime.getProvider(id)
      if (provider) {
        const configured = authentication === 'none'
          ? {
              ...provider,
              auth: { apiKey: { ...provider.auth.apiKey, name: provider.name, check: undefined, resolve: async () => ({ auth: {}, source: 'explicitly unauthenticated' }) } },
            }
          : provider
        runtime.registerNativeProvider(withProviderRequestHeaders(withProviderStream(withProviderRequestContext(configured), record), headers, authentication))
      }
    },
  }
}
