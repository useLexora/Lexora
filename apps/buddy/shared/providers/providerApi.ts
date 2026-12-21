import type { RuntimeNotificationContract, RuntimeRequestContract } from '../runtime/apiContract'
import type { DeepReadonly } from '../runtime/apiValidation'
import { z } from 'zod'
import { BUDDY_DOCUMENT_MIME_TYPES } from '../conversation/attachmentFormats'
import { BUDDY_SERVICE_TIERS, BUDDY_THINKING_LEVELS } from '../conversation/modelSelection'
import { idSchema, timestampSchema, validationRequestSchemas, validationResponseSchemas } from '../runtime/apiValidation'
import { modelCapabilitiesSchema, modelCapabilityOverridesSchema } from './providerCapabilities'
import { modelCatalogReferenceSchema, modelCatalogResolutionSchema } from './providerCatalog'
import { providerRequestHeadersSchema } from './providerHeaders'
import { customProviderAuthenticationSchema, customProviderInputSchema, defaultModelSchema, providerBaseUrlSchema, providerDisplayNameSchema, providerModelInputSchema, supportsUnauthenticatedProviderApi } from './providerInput'
import { providerModelTypeSchema } from './providerModelType'

export const providerSchema = z.object({
  authentication: z.enum(['api_key', 'oauth', 'none']).default('api_key'),
  plugin: z.object({ id: z.string(), managementPage: z.boolean() }).strict().optional(),
  requestHeaders: providerRequestHeadersSchema.default([]),
  activeRunCount: z.number().int().nonnegative(),
  added: z.boolean(),
  api: z.string().nullable(),
  authTypes: z.array(z.enum(['api_key', 'oauth'])),
  baseUrl: z.string().nullable(),
  builtinProviderId: idSchema.nullable(),
  canSyncModels: z.boolean(),
  supportsClassifierModels: z.boolean().optional(),
  custom: z.boolean(),
  description: z.string().max(200).nullable(),
  displayName: z.string().min(1),
  enabled: z.boolean(),
  enabledModelCount: z.number().int().nonnegative(),
  id: idSchema,
  modelCount: z.number().int().nonnegative(),
  setupComplete: z.boolean(),
  status: z.enum(['available', 'authentication_required', 'unavailable']),
  credentialUnavailable: z.boolean().optional(),
  storedCredentialType: z.enum(['api_key', 'oauth']).nullable(),
  syncUnavailableReason: z.enum(['authentication_required', 'credential_unavailable', 'unsupported_api']).nullable(),
}).strict()

export const builtinProviderPresetSchema = providerSchema.pick({
  id: true,
  displayName: true,
  authTypes: true,
  baseUrl: true,
})

export const modelSnapshotSchema = z.object({
  checkedAt: timestampSchema.nullable(),
  errorCount: z.number().int().nonnegative(),
  generatedAt: timestampSchema.nullable(),
  lastAttemptAt: timestampSchema.nullable(),
  modelCount: z.number().int().nonnegative(),
  providerCount: z.number().int().nonnegative(),
  source: z.enum(['builtin', 'remote']),
  updatedAt: timestampSchema.nullable(),
}).strict()

export const modelSchema = z.object({
  type: providerModelTypeSchema.default('chat'),
  sourceType: providerModelTypeSchema.default('chat'),
  typeOverride: providerModelTypeSchema.nullable().default(null),
  toolCalling: z.boolean().optional(),
  api: z.string().min(1),
  available: z.boolean(),
  catalogMatch: z.enum(['matched', 'ambiguous', 'unmatched', 'not_applicable']),
  catalog: modelCatalogResolutionSchema,
  metadataKnown: z.boolean(),
  capabilities: z.array(z.string().min(1)),
  fileInputMimeTypes: z.array(z.enum(BUDDY_DOCUMENT_MIME_TYPES)),
  capabilityOverrides: modelCapabilityOverridesSchema.nullable(),
  sourceCapabilities: modelCapabilitiesSchema,
  contextWindow: z.number().int().positive().nullable(),
  displayName: z.string().min(1),
  enabled: z.boolean(),
  hasParameterOverride: z.boolean(),
  lastSeenAt: timestampSchema.nullable(),
  maxTokens: z.number().int().positive().nullable(),
  modelId: idSchema,
  overrideContextWindow: z.number().int().positive().nullable(),
  overrideMaxTokens: z.number().int().positive().nullable(),
  providerId: idSchema,
  reasoningOptions: z.array(z.enum(BUDDY_THINKING_LEVELS)),
  serviceTiers: z.array(z.object({
    displayName: z.string().min(1),
    id: z.enum(BUDDY_SERVICE_TIERS),
  }).strict()),
  source: z.enum(['builtin', 'manual', 'synced']),
  sourceContextWindow: z.number().int().positive().nullable(),
  sourceMaxTokens: z.number().int().positive().nullable(),
  sourceParametersUpdated: z.boolean(),
}).strict().superRefine((model, context) => {
  if (model.type !== 'chat') {
    if ([model.contextWindow, model.maxTokens, model.sourceContextWindow, model.sourceMaxTokens, model.overrideContextWindow, model.overrideMaxTokens].some(value => value !== null) || model.hasParameterOverride)
      context.addIssue({ code: 'custom', message: 'Non-chat models do not use chat token parameters' })
    return
  }
  if (model.sourceContextWindow === null || model.sourceMaxTokens === null) {
    context.addIssue({ code: 'custom', message: 'Chat models require token parameters' })
    return
  }
  const hasOverridePair = model.overrideContextWindow !== null && model.overrideMaxTokens !== null
  const hasPartialOverride = (model.overrideContextWindow === null) !== (model.overrideMaxTokens === null)
  if (hasPartialOverride || model.hasParameterOverride !== hasOverridePair) {
    context.addIssue({
      code: 'custom',
      message: 'Model parameter overrides must be present as one atomic pair',
      path: ['hasParameterOverride'],
    })
  }
  if (model.sourceMaxTokens > model.sourceContextWindow) {
    context.addIssue({
      code: 'custom',
      message: 'Source max tokens cannot exceed the source context window',
      path: ['sourceMaxTokens'],
    })
  }
  const effectiveContextWindow = model.overrideContextWindow ?? model.sourceContextWindow
  const effectiveMaxTokens = model.overrideMaxTokens ?? model.sourceMaxTokens
  if (
    model.contextWindow !== effectiveContextWindow
    || model.maxTokens !== effectiveMaxTokens
    || effectiveMaxTokens > effectiveContextWindow
  ) {
    context.addIssue({
      code: 'custom',
      message: 'Effective model parameters must match the override or source pair',
      path: ['contextWindow'],
    })
  }
})

export const modelParametersOverrideSchema = z.object({
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
}).strict().refine(value => value.maxTokens <= value.contextWindow)

export const customProviderModelSchema = z.object({
  type: providerModelTypeSchema.optional(),
  contextWindow: z.number().int().positive().optional(),
  id: z.string().trim().min(1).max(200),
  input: z.array(z.enum(['text', 'image'])).min(1),
  maxTokens: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  reasoning: z.boolean(),
}).strict().refine(model => (
  model.maxTokens === undefined
  || model.contextWindow === undefined
  || model.maxTokens <= model.contextWindow
))

export const customProviderSchema = z.object({
  authentication: customProviderAuthenticationSchema,
  requestHeaders: providerRequestHeadersSchema.optional(),
  api: z.enum([
    'anthropic-messages',
    'azure-openai-responses',
    'bedrock-converse-stream',
    'google-generative-ai',
    'google-vertex',
    'mistral-conversations',
    'openai-codex-responses',
    'openai-completions',
    'openai-responses',
    'pi-messages',
    'typesafe-system-one',
  ]),
  baseUrl: providerBaseUrlSchema,
  description: z.string().trim().max(200).optional(),
  displayName: providerDisplayNameSchema,
  enabled: z.boolean(),
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
  models: z.array(customProviderModelSchema).default([]),
}).strict().superRefine((provider, context) => {
  if (provider.authentication === 'none' && !supportsUnauthenticatedProviderApi(provider.api))
    context.addIssue({ code: 'custom', message: 'This API requires authentication', path: ['authentication'] })
  const ids = new Set<string>()
  for (const [index, model] of provider.models.entries()) {
    if (ids.has(model.id)) {
      context.addIssue({
        code: 'custom',
        message: 'Model identifiers must be unique',
        path: ['models', index, 'id'],
      })
    }
    ids.add(model.id)
  }
})

export const providerAuthChallengeSchema = z.object({
  challengeId: z.uuid(),
  expiresInSeconds: z.number().positive().optional(),
  instructions: z.string().optional(),
  intervalSeconds: z.number().positive().optional(),
  links: z.array(z.object({
    label: z.string().optional(),
    url: z.url(),
  }).strict()).optional(),
  message: z.string().optional(),
  options: z.array(z.object({
    description: z.string().optional(),
    id: z.string(),
    label: z.string(),
  }).strict()).optional(),
  placeholder: z.string().optional(),
  providerId: idSchema,
  type: z.enum([
    'auth_url',
    'device_code',
    'info',
    'manual_code',
    'progress',
    'secret',
    'select',
    'text',
  ]),
  url: z.url().optional(),
  userCode: z.string().optional(),
  verificationUri: z.url().optional(),
}).strict()

export const defaultModelSelectionSchema = z.object({
  modelId: idSchema,
  providerId: idSchema,
  reasoning: z.enum(BUDDY_THINKING_LEVELS).nullable(),
}).strict()

export type LocalCustomProvider = z.input<typeof customProviderSchema>

export type LocalBuiltinProviderPreset = DeepReadonly<z.infer<typeof builtinProviderPresetSchema>>

export type LocalCustomProviderModel = z.input<typeof customProviderModelSchema>

export type LocalDefaultModel = DeepReadonly<z.infer<typeof defaultModelSelectionSchema>>

export type LocalModelSnapshot = DeepReadonly<z.infer<typeof modelSnapshotSchema>>

export type LocalProvider = DeepReadonly<z.infer<typeof providerSchema>>

export type LocalProviderAuthChallenge = DeepReadonly<z.infer<typeof providerAuthChallengeSchema>>

export type LocalRuntimeModelOption = DeepReadonly<z.infer<typeof modelSchema>>

export const providersRequestSchemas = {
  listModels: z.object({ providerId: z.string().nullable().optional() }).strict(),
  providerAuthCancel: z.object({ challengeId: z.uuid() }).strict(),
  providerAuthResponse: z.object({
    challengeId: z.uuid(),
    value: z.string().max(64 * 1024),
  }).strict(),
  providerId: z.object({ providerId: idSchema }).strict(),
  providerRename: z.object({ providerId: idSchema, displayName: providerDisplayNameSchema, requestHeaders: providerRequestHeadersSchema.optional() }).strict(),
  providerEnabled: z.object({
    enabled: z.boolean(),
    providerId: idSchema,
  }).strict(),
  providerLogin: z.object({
    authType: z.enum(['api_key', 'oauth']),
    providerId: idSchema,
  }).strict(),
  providerManualModel: z.object({
    model: customProviderModelSchema,
    providerId: idSchema,
  }).strict(),
  providerModel: z.object({
    modelId: idSchema,
    providerId: idSchema,
  }).strict(),
  providerModelParameters: z.object({
    modelId: idSchema,
    parameters: modelParametersOverrideSchema,
    providerId: idSchema,
  }).strict(),
  providerModelCapabilities: z.object({
    modelId: idSchema,
    providerId: idSchema,
    capabilities: modelCapabilityOverridesSchema.nullable(),
  }).strict(),
  providerModelCatalogSource: z.object({
    modelId: idSchema,
    providerId: idSchema,
    source: modelCatalogReferenceSchema.nullable(),
  }).strict(),
  providerModelEnabled: z.object({
    enabled: z.boolean(),
    modelId: idSchema,
    providerId: idSchema,
  }).strict(),
  providerModelsEnabled: z.object({
    enabled: z.boolean(),
    modelIds: z.array(idSchema).min(1).max(2_000),
    providerId: idSchema,
  }).strict(),
  providerUpsert: z.object({ provider: customProviderSchema }).strict(),
  defaultModel: z.object({
    model: defaultModelSelectionSchema.nullable(),
  }).strict(),
} as const

export const providersResponseSchemas = {
  builtinPresets: z.array(builtinProviderPresetSchema),
  modelSnapshot: modelSnapshotSchema,
  model: modelSchema,
  models: z.array(modelSchema),
  optionalDefaultModel: defaultModelSelectionSchema.nullable(),
  provider: providerSchema,
  providerAuthChallenge: providerAuthChallengeSchema,
  providers: z.array(providerSchema),
} as const

export const providersRpc = {
  list: { method: 'providers.list', input: validationRequestSchemas.empty, response: providersResponseSchemas.providers },
  listBuiltinPresets: { method: 'providers.listBuiltinPresets', input: validationRequestSchemas.empty, response: providersResponseSchemas.builtinPresets },
  rename: { method: 'providers.rename', input: providersRequestSchemas.providerRename, response: providersResponseSchemas.provider },
  add: { method: 'providers.add', input: providersRequestSchemas.providerId, response: providersResponseSchemas.provider },
  listModels: { method: 'providers.listModels', input: z.object({ providerId: idSchema.nullable().optional() }).strict(), response: providersResponseSchemas.models },
  getModelSnapshot: { method: 'providers.getModelSnapshot', input: validationRequestSchemas.empty, response: providersResponseSchemas.modelSnapshot },
  getDefaultModel: { method: 'providers.getDefaultModel', input: validationRequestSchemas.empty, response: providersResponseSchemas.optionalDefaultModel },
  login: { method: 'providers.login', input: providersRequestSchemas.providerLogin, response: validationResponseSchemas.mutation },
  respondToAuth: { method: 'providers.respondToAuth', input: z.object({ challengeId: z.uuid(), value: z.string() }).strict(), response: validationResponseSchemas.mutation },
  cancelAuth: { method: 'providers.cancelAuth', input: providersRequestSchemas.providerAuthCancel, response: validationResponseSchemas.mutation },
  logout: { method: 'providers.logout', input: providersRequestSchemas.providerId, response: validationResponseSchemas.mutation },
  clearCredential: { method: 'providers.clearCredential', input: providersRequestSchemas.providerId, response: validationResponseSchemas.mutation },
  remove: { method: 'providers.remove', input: providersRequestSchemas.providerId, response: validationResponseSchemas.mutation },
  setEnabled: { method: 'providers.setEnabled', input: providersRequestSchemas.providerEnabled, response: providersResponseSchemas.provider },
  setModelEnabled: { method: 'providers.setModelEnabled', input: providersRequestSchemas.providerModelEnabled, response: providersResponseSchemas.model },
  setModelsEnabled: { method: 'providers.setModelsEnabled', input: providersRequestSchemas.providerModelsEnabled, response: providersResponseSchemas.models },
  removeModel: { method: 'providers.removeModel', input: providersRequestSchemas.providerModel, response: validationResponseSchemas.mutation },
  setModelParameters: { method: 'providers.setModelParameters', input: providersRequestSchemas.providerModelParameters, response: providersResponseSchemas.model },
  setModelType: {
    method: 'providers.setModelType',
    input: z.object({ providerId: idSchema, modelId: idSchema, type: providerModelTypeSchema.nullable() }).strict(),
    response: modelSchema,
  },
  setModelCapabilities: { method: 'providers.setModelCapabilities', input: providersRequestSchemas.providerModelCapabilities, response: providersResponseSchemas.model },
  setModelCatalogSource: { method: 'providers.setModelCatalogSource', input: providersRequestSchemas.providerModelCatalogSource, response: providersResponseSchemas.model },
  acknowledgeModelSourceUpdate: { method: 'providers.acknowledgeModelSourceUpdate', input: providersRequestSchemas.providerModel, response: providersResponseSchemas.model },
  restoreModelSourceParameters: { method: 'providers.restoreModelSourceParameters', input: providersRequestSchemas.providerModel, response: providersResponseSchemas.model },
  setDefaultModel: { method: 'providers.setDefaultModel', input: z.object({ model: defaultModelSchema.nullable() }).strict(), response: providersResponseSchemas.optionalDefaultModel },
  syncModels: { method: 'providers.syncModels', input: providersRequestSchemas.providerId, response: providersResponseSchemas.models },
  refreshModelSnapshot: { method: 'providers.refreshModelSnapshot', input: validationRequestSchemas.empty, response: providersResponseSchemas.modelSnapshot },
  upsertManualModel: { method: 'providers.upsertManualModel', input: z.object({ model: providerModelInputSchema, providerId: idSchema }).strict(), response: providersResponseSchemas.model },
  createCustom: { method: 'providers.createCustom', input: customProviderInputSchema, response: providersResponseSchemas.provider },
  upsertCustom: { method: 'providers.upsertCustom', input: customProviderInputSchema, response: providersResponseSchemas.provider },
} as const satisfies Record<string, RuntimeRequestContract>

export const providerChangedSchema = z.object({ source: z.enum(['catalog', 'metadata', 'credentials']), revision: z.number().int().nonnegative() }).strict()
export type ProviderChanged = z.infer<typeof providerChangedSchema>

export const providerNotifications = {
  changed: { method: 'providers.changed', params: providerChangedSchema },
  authChallenge: { method: 'providers.authChallenge', params: providerAuthChallengeSchema },
} as const satisfies Record<string, RuntimeNotificationContract>
