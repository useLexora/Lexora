import type { Api, ClassifierApi, ClassifierModel, Model } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { BuddyServiceTierOption } from '../../../shared/conversation/modelSelection'
import type { BuiltinProviderConfigRepository } from '../storage/builtinProviderConfigRepository'
import type { ProviderConfigRepository } from '../storage/providerConfigRepository'
import type { ProviderStateRepository } from '../storage/providerStateRepository'
import type { ModelMetadataCatalog } from './ModelsDevCatalog'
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

export interface ProviderExecutionModelInput {
  contextWindow: number | null
  maxTokens: number | null
  modelId: string
  providerId: string
}

export interface ResolvedProviderSessionModel {
  model: Model<Api>
  runtime: ModelRuntime
}

export interface ClassifierModelSelection {
  providerId: string
  modelId: string
}

export interface ChatModelSelection {
  providerId: string
  modelId: string
}

export interface ResolvedClassifierSession {
  model: ClassifierModel<ClassifierApi>
  runtime: ModelRuntime
  displayName: string
  input: readonly ('text' | 'image')[]
}

export interface EnabledClassifierModel {
  providerId: string
  modelId: string
  displayName: string
  input: readonly ('text' | 'image')[]
}

export interface ProviderExecutionModelResolverOptions {
  isPluginAvailable?: (providerId: string) => boolean
  builtins: Pick<BuiltinProviderConfigRepository, 'findById'>
  configs?: Pick<ProviderConfigRepository, 'findById'>
  credentialStatus: ProviderCredentialStatus
  metadata: Pick<ModelMetadataCatalog, 'getModels'>
  modelCatalog: Pick<
    ProviderModelCatalog,
    'getModelType' | 'isEnabledAvailable' | 'resolve' | 'listClassifierModels'
  >
  sessionRuntime?: ModelRuntime
  states: Pick<ProviderStateRepository, 'findByProviderId'>
}

export class ProviderExecutionModelResolver {
  readonly #isPluginAvailable: NonNullable<ProviderExecutionModelResolverOptions['isPluginAvailable']>
  readonly #builtins: ProviderExecutionModelResolverOptions['builtins']
  readonly #configs: ProviderExecutionModelResolverOptions['configs']
  readonly #credentialStatus: ProviderCredentialStatus
  readonly #metadata: ProviderExecutionModelResolverOptions['metadata']
  readonly #modelCatalog: ProviderExecutionModelResolverOptions['modelCatalog']
  readonly #sessionRuntime?: ModelRuntime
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
    if (!this.#enabledChat(input.providerId, input.modelId))
      throw new ProviderUnavailableError()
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
    if (!this.#enabledChat(input.providerId, input.modelId))
      throw new ProviderUnavailableError()
    return this.resolve(input)
  }

  async resolveSession(input: ProviderExecutionModelInput): Promise<ResolvedProviderSessionModel> {
    return {
      model: await this.resolveAvailable(input),
      runtime: this.getRuntime(),
    }
  }

  isChatModelAvailable(selection: ChatModelSelection): boolean {
    if (!this.#enabledChat(selection.providerId, selection.modelId) || !this.#sessionRuntime)
      return false
    try {
      this.#modelCatalog.resolve(selection.providerId, selection.modelId)
      return true
    }
    catch {
      return false
    }
  }

  isClassifierModelAvailable(selection: ClassifierModelSelection): boolean {
    return this.#selectedClassifier(selection) !== null && this.#authenticated(selection.providerId)
  }

  async resolveClassifierModel(selection: ClassifierModelSelection): Promise<ClassifierModel<ClassifierApi>> {
    return (await this.resolveClassifierSession(selection)).model
  }

  async resolveClassifierSession(selection: ClassifierModelSelection): Promise<ResolvedClassifierSession> {
    if (!this.#selectedClassifier(selection))
      throw new ProviderUnavailableError()
    const config = this.#configs?.findById(selection.providerId)
    if (config?.authentication !== 'none') {
      if (config?.credentialRef === null)
        throw new ProviderAuthenticationRequiredError()
      await this.#credentialStatus.requireType(selection.providerId)
    }
    const selected = this.#selectedClassifier(selection)
    if (!selected)
      throw new ProviderUnavailableError()
    const input = selected.model.input
    const runtimeInput = selected.runtimeModel.input
    const runtimeModel = runtimeInput.length === input.length && input.every(item => runtimeInput.includes(item))
      ? selected.runtimeModel
      : { ...selected.runtimeModel, input: [...input] }
    return {
      model: runtimeModel,
      runtime: this.getRuntime(),
      displayName: selected.model.displayName,
      input,
    }
  }

  listEnabledClassifierModels(): readonly EnabledClassifierModel[] {
    return this.#modelCatalog.listClassifierModels().flatMap((model) => {
      const selection = { providerId: model.providerId, modelId: model.modelId }
      return this.isClassifierModelAvailable(selection)
        ? [{
            providerId: model.providerId,
            modelId: model.modelId,
            displayName: model.displayName,
            input: model.input,
          }]
        : []
    })
  }

  #enabledChat(providerId: string, modelId: string): boolean {
    return Boolean(this.#states.findByProviderId(providerId)?.enabled)
      && this.#modelCatalog.getModelType(providerId, modelId) === 'chat'
      && this.#modelCatalog.isEnabledAvailable(providerId, modelId)
  }

  #selectedClassifier(selection: ClassifierModelSelection) {
    const state = this.#states.findByProviderId(selection.providerId)
    if (!state?.enabled)
      return null
    const model = this.#modelCatalog.listClassifierModels().find(item => item.providerId === selection.providerId && item.modelId === selection.modelId)
    if (!model?.enabled || !model.available)
      return null
    const runtimeModel = this.#sessionRuntime?.getModelOfType('classifier', selection.providerId, selection.modelId)
    if (!runtimeModel)
      return null
    return { model, runtimeModel }
  }

  #authenticated(providerId: string): boolean {
    const config = this.#configs?.findById(providerId)
    if (config?.authentication === 'none')
      return true
    return this.#credentialStatus.type(providerId) !== null
  }

  getRuntime(): ModelRuntime {
    if (!this.#sessionRuntime)
      throw new ProviderUnavailableError()
    return this.#sessionRuntime
  }

  getServiceTiers(input: { api: string, modelId: string, providerId: string }): ReadonlyArray<BuddyServiceTierOption> {
    const providerId = this.resolveSourceProviderId(input.providerId)
    const supportsFast = (providerId === 'openai-codex' && input.api === 'openai-codex-responses')
      || (providerId === 'openai' && input.api === 'openai-responses'
        && this.#metadata.getModels('openai').some(model => model.id === input.modelId && model.fastMode))
    return supportsFast ? [{ displayName: 'Fast', id: BUDDY_FAST_SERVICE_TIER }] : []
  }

  resolveSourceProviderId(providerId: string): string {
    return this.#builtins.findById(providerId)?.builtinProviderId ?? providerId
  }
}
