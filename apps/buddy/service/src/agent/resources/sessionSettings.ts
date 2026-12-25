import type { SettingsManager } from '@earendil-works/pi-coding-agent'
import { DEFAULT_MODEL_RETRY_LIMIT } from '../../../../shared/runtime/runtimePreferences'

type Settings = ReturnType<SettingsManager['getSettings']>
type ModelKey = Parameters<SettingsManager['getCompactionSettings']>[0]

// The service owns its settings. No CLI configuration or workspace settings
// are read, and session overrides (including retry limits) never reach disk.
export function createBuddySettingsManager(): SettingsManager {
  let trusted = false
  let settings: Settings = {
    cacheWarming: 'off',
    retry: {
      enabled: true,
      maxRetries: DEFAULT_MODEL_RETRY_LIMIT,
      baseDelayMs: 2_000,
      maxAgentDelayMs: 60_000,
      provider: { maxRetries: 0 },
    },
    enableAnalytics: false,
    extensions: [],
    packages: [],
    prompts: [],
    skills: [],
    themes: [],
  }
  function applyOverrides(overrides: Settings) {
    const next = structuredClone(overrides)
    settings = {
      ...settings,
      ...next,
      ...next.retry && { retry: { ...settings.retry, ...next.retry, provider: { ...settings.retry?.provider, ...next.retry.provider } } },
      ...next.compaction && { compaction: { ...settings.compaction, ...next.compaction } },
      ...next.images && { images: { ...settings.images, ...next.images } },
    }
  }
  function tokens(model: ModelKey, key: 'reserveTokens' | 'keepRecentTokens', fallback: number) {
    const override = model && settings.compaction?.modelOverrides?.[`${model.provider}/${model.id}`]
    const value = override?.[key] ?? settings.compaction?.[key] ?? fallback
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`Invalid compaction.${key} setting`)
    return value
  }
  const state = {
    getSettings: () => structuredClone(settings),
    applyOverrides,
    setProjectTrusted: (value) => { trusted = value },
    isProjectTrusted: () => trusted,
    getDefaultModel: () => settings.defaultModel,
    getDefaultProvider: () => settings.defaultProvider,
    setDefaultModelAndProvider: (provider, id) => {
      settings.defaultProvider = provider
      settings.defaultModel = id
    },
    getDefaultThinkingLevel: () => settings.defaultThinkingLevel,
    setDefaultThinkingLevel: (level) => { settings.defaultThinkingLevel = level },
    getModelThinkingLevel: (provider, id) => settings.modelThinkingLevels?.[`${provider}/${id}`],
    getAllModelThinkingLevels: () => ({ ...settings.modelThinkingLevels }),
    getEnabledModels: () => settings.enabledModels?.slice(),
    setEnabledModels: (models) => { settings.enabledModels = models?.slice() },
    getDefaultTools: () => undefined,
    getTheme: () => undefined,
    getShellCommandPrefix: () => undefined,
    getShellPath: () => undefined,
    getCacheWarmingMode: () => settings.cacheWarming ?? 'off',
    setCacheWarmingMode: (mode) => { settings.cacheWarming = mode },
    getBlockImages: () => settings.images?.blockImages ?? false,
    getImageAutoResize: () => settings.images?.autoResize ?? true,
    getCompactionEnabled: () => settings.compaction?.enabled ?? true,
    setCompactionEnabled: enabled => applyOverrides({ compaction: { enabled } }),
    getCompactionSettings: model => ({
      enabled: settings.compaction?.enabled ?? true,
      reserveTokens: tokens(model, 'reserveTokens', 16_384),
      keepRecentTokens: tokens(model, 'keepRecentTokens', 20_000),
    }),
    getBranchSummarySettings: () => ({ reserveTokens: 16_384, skipPrompt: false, ...settings.branchSummary }),
    getRetryEnabled: () => settings.retry?.enabled ?? true,
    setRetryEnabled: enabled => applyOverrides({ retry: { enabled } }),
    getRetrySettings: () => ({
      enabled: settings.retry?.enabled ?? true,
      maxRetries: settings.retry?.maxRetries ?? DEFAULT_MODEL_RETRY_LIMIT,
      baseDelayMs: settings.retry?.baseDelayMs ?? 2_000,
      maxAgentDelayMs: settings.retry?.maxAgentDelayMs ?? 60_000,
    }),
    getProviderRetrySettings: () => ({
      timeoutMs: settings.retry?.provider?.timeoutMs,
      maxRetries: settings.retry?.provider?.maxRetries,
      maxRetryDelayMs: settings.retry?.provider?.maxRetryDelayMs ?? 60_000,
    }),
    getTransport: () => settings.transport ?? 'auto',
    getSteeringMode: () => settings.steeringMode ?? 'one-at-a-time',
    getFollowUpMode: () => settings.followUpMode ?? 'one-at-a-time',
    setSteeringMode: (mode) => { settings.steeringMode = mode },
    setFollowUpMode: (mode) => { settings.followUpMode = mode },
    getThinkingBudgets: () => settings.thinkingBudgets,
    getHttpIdleTimeoutMs: () => 300_000,
    getWebSocketConnectTimeoutMs: () => undefined,
  } satisfies Partial<SettingsManager>
  return state as SettingsManager
}
