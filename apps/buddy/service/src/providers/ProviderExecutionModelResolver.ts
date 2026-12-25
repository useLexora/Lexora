import type { Api, Model } from '@earendil-works/pi-ai'
import type { BuddyServiceTierOption } from '../../../shared/conversation/modelSelection'
import type { BuiltinProviderConfigRepository } from '../storage/builtinProviderConfigRepository'
import type { ProviderConfigRepository } from '../storage/providerConfigRepository'
import type { ProviderStateRepository } from '../storage/providerStateRepository'
import type { ModelMetadataCatalog } from './ModelsDevCatalog'
import type { BuddyModelRuntime } from './nativeModelRuntime'
import type { ProviderCredentialStatus } from './ProviderCredentialStatus'
import type { ProviderModelCatalog } from './ProviderModelCatalog'
import { BUDDY_FAST_SERVICE_TIER } from '../../../shared/conversation/modelSelection'
import { pluginChatApi, pluginProviderPrefix } from '../../../shared/extensions/extensionChat'
import {
  ProviderAuthenticationRequiredError,
  ProviderUnavailableError,
  ProviderValidationError,
} from './ProviderFailure'
import { modelParametersOverrideSchema } from './providerSchemas'

interface ServiceTierInput {
  api: string
  modelId: string
  providerId: string
}

export interface ProviderExecutionModelInput {
  contextWindow: number | null
  maxTokens: number | null
  modelId: string
  providerId: string
}

export interface ResolvedProviderSessionModel {
  model: Model<Api>
  runtime: BuddyModelRuntime
}

export interface ProviderExecutionModelResolverOptions {
  isPluginAvailable?: (providerId: string) => boolean
  builtins: Pick<BuiltinProviderConfigRepository, 'findById' | 'listSources'>
  configs?: Pick<ProviderConfigRepository, 'findById'>
  credentialStatus: ProviderCredentialStatus
  metadata: Pick<ModelMetadataCatalog, 'getModels'>
  modelCatalog: Pick<
    ProviderModelCatalog,
    'isEnabledAvailable' | 'resolve'
  >
  sessionRuntime?: BuddyModelRuntime
  states: Pick<ProviderStateRepository, 'findByProviderId'>
}

export class ProviderExecutionModelResolver {
  readonly #isPluginAvailable: NonNullable<ProviderExecutionModelResolverOptions['isPluginAvailable']>
  readonly #builtins: ProviderExecutionModelResolverOptions['builtins']
  readonly #configs: ProviderExecutionModelResolverOptions['configs']
  readonly #credentialStatus: ProviderCredentialStatus
  readonly #metadata: ProviderExecutionModelResolverOptions['metadata']
  readonly #modelCatalog: ProviderExecutionModelResolverOptions['modelCatalog']
  readonly #sessionRuntime?: BuddyModelRuntime
  readonly #states: ProviderExecutionModelResolverOptions['states']

  constructor(options: ProviderExecutionModelResolverOptions) {
    this.#isPluginAvailable = options.isPluginAvailable ?? (() => false)
    this.#builtins = options.builtins
    this.#configs = options.configs
    this.#credentialStatus = options.credentialStatus
    this.#metadata = options.metadata
    this.#modelCatalog = options.modelCatalog
    this.#sessionRuntime = options.sessionRuntime
    this.#states = options.states
  }

  resolve(input: ProviderExecutionModelInput): Model<Api> {
    const model = this.#modelCatalog.resolve(input.providerId, input.modelId)
    if (input.contextWindow === null && input.maxTokens === null)
      return model
    const parameters = modelParametersOverrideSchema.safeParse({
      contextWindow: input.contextWindow,
      maxTokens: input.maxTokens,
    })
    if (!parameters.success)
      throw new ProviderValidationError()
    if (model.api === pluginChatApi && (parameters.data.contextWindow > model.contextWindow || parameters.data.maxTokens > model.maxTokens))
      throw new ProviderUnavailableError()
    return { ...model, ...parameters.data }
  }

  async resolveAvailable(input: ProviderExecutionModelInput): Promise<Model<Api>> {
    const state = this.#states.findByProviderId(input.providerId)
    if (!state?.enabled || !this.#modelCatalog.isEnabledAvailable(
      input.providerId,
      input.modelId,
    )) {
      throw new ProviderUnavailableError()
    }
    input = { ...input }
    if (input.providerId.startsWith(pluginProviderPrefix)) {
      if (!this.#isPluginAvailable(input.providerId))
        throw new ProviderUnavailableError()
    }
    else if (this.#configs?.findById(input.providerId)?.authentication !== 'none') {
      if (this.#configs?.findById(input.providerId)?.credentialRef === null)
        throw new ProviderAuthenticationRequiredError()
      await this.#credentialStatus.requireType(input.providerId)
    }
    if (!this.#states.findByProviderId(input.providerId)?.enabled || !this.#modelCatalog.isEnabledAvailable(input.providerId, input.modelId))
      throw new ProviderUnavailableError()
    return this.resolve(input)
  }

  async resolveSession(input: ProviderExecutionModelInput): Promise<ResolvedProviderSessionModel> {
    return {
      model: await this.resolveAvailable(input),
      runtime: this.getRuntime(),
    }
  }

  getRuntime(): BuddyModelRuntime {
    if (!this.#sessionRuntime)
      throw new ProviderUnavailableError()
    return this.#sessionRuntime
  }

  serviceTierReader(ids: readonly string[]): Pick<ProviderExecutionModelResolver, 'getServiceTiers'> {
    const sources = this.#builtins.listSources(ids)
    return {
      getServiceTiers: input => this.getSourceServiceTiers(input, sources.get(input.providerId) ?? input.providerId),
    }
  }

  getServiceTiers(input: ServiceTierInput): ReadonlyArray<BuddyServiceTierOption> {
    return this.getSourceServiceTiers(input, this.resolveSourceProviderId(input.providerId))
  }

  getSourceServiceTiers(input: Pick<ServiceTierInput, 'api' | 'modelId'>, providerId: string): ReadonlyArray<BuddyServiceTierOption> {
    const supportsFast = (providerId === 'openai-codex' && input.api === 'openai-codex-responses')
      || (providerId === 'openai' && input.api === 'openai-responses'
        && this.#metadata.getModels('openai').some(model => model.id === input.modelId && model.fastMode))
    return supportsFast ? [{ displayName: 'Fast', id: BUDDY_FAST_SERVICE_TIER }] : []
  }

  resolveSourceProviderId(providerId: string): string {
    return this.#builtins.findById(providerId)?.builtinProviderId ?? providerId
  }
}
