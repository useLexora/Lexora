import type { ZodError } from 'zod'
import type { EventSnapshot } from '../../../shared/events/eventTypes'
import type { ImagePreferences } from '../../../shared/images/imagePreferences'
import type { NotificationSoundAsset } from '../../../shared/notifications/notificationSound'
import type { NetworkOperation } from '../../../shared/permissions/networkPermissions'
import type { LexoraConfig, LexoraConfigPatch } from '../../shared/desktopApi'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'
import { parse, stringify } from 'smol-toml'
import { z } from 'zod'
import { browserPreferencesSchema, DEFAULT_BROWSER_PREFERENCES } from '../../../shared/browser/browserPreferences'
import { DESKTOP_NAVIGATION_LAYOUTS } from '../../../shared/desktopNavigationLayout'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { extensionAuthorSchema } from '../../../shared/extensions/extensionIdentity'
import { BUILTIN_FILE_ICON_THEME, fileIconPreferenceSchema } from '../../../shared/icons/fileIconTheme'
import { imagePreferencesSchema } from '../../../shared/images/imagePreferences'
import { DEFAULT_DESKTOP_EXIT_BEHAVIOR, desktopExitBehaviorSchema } from '../../../shared/lifecycle/exitBehavior'
import { downloadSettingsSchema } from '../../../shared/network/downloadSettings'
import { DEFAULT_PROXY_SETTINGS, proxySettingsSchema } from '../../../shared/network/proxySettings'
import { DEFAULT_NOTIFICATION_SOUND_PREFERENCES, notificationSoundAssetIdSchema, notificationSoundAssetSchema, notificationSoundPreferencesPatchSchema, notificationSoundPreferencesSchema } from '../../../shared/notifications/notificationSound'
import { EMPTY_FEATURE_DISCOVERY, featureDiscoverySchema } from '../../../shared/onboarding/featureDiscovery'
import { upsertNetworkPermission } from '../../../shared/permissions/networkPermissions'
import { BUDDY_PERMISSION_MODES } from '../../../shared/permissions/permissionMode'
import { DEFAULT_RUNTIME_PREFERENCES, runtimePreferencesSchema } from '../../../shared/runtime/runtimePreferences'
import { keybindingsSchema } from '../../../shared/shortcuts/keybindingSchema'
import { speechPreferencesSchema } from '../../../shared/speech/speechApi'
import { DEFAULT_LOCAL_BACKUP_LIMIT, localBackupLimitSchema } from '../../../shared/storage/backupRetention'
import { DESKTOP_ACCENT_COLORS, legacyThemePreferenceSchema, migrateThemePreference, themePreferenceSchema } from '../../../shared/theme/themePreferences'
import { DEFAULT_TYPOGRAPHY, typographyPreferencesSchema } from '../../../shared/typography/typographyPreferences'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES, DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS, DESKTOP_CHAT_OUTLINE_POSITIONS, DESKTOP_CHAT_READING_WIDTHS, DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH, DESKTOP_TASK_SIDEBAR_SECTIONS } from '../../shared/desktopApi'
import { desktopChatWelcomeItemsSchema } from '../../shared/desktopApiSchemas'

import { isPresetWelcomeId, normalizeDesktopChatWelcomePreference } from '../../shared/desktopChatWelcome'
import { desktopUpdateChannelSchema } from '../../shared/desktopUpdates'
import { isWelcomeCompanionImageDataUrl, welcomeCompanionImageSchema, welcomeCompanionImagesSchema } from '../../shared/welcomeCompanionImage'
import { runProfileWrite } from '../storage/profileWrites'

function migrateWelcomeItems(value: unknown): unknown {
  if (!Array.isArray(value))
    return value
  return value.filter(item => asRecord(item).id !== 'orchestrating').map((item) => {
    const record = asRecord(item)
    if (record.kind !== undefined || typeof record.id !== 'string')
      return item
    return isPresetWelcomeId(record.id)
      ? { kind: 'preset', id: record.id }
      : { kind: 'custom', id: record.id, text: record.text }
  })
}

const taskSidebarPinnedItemSchema = z.discriminatedUnion('kind', [
  z.object({ id: z.string().min(1).max(128), kind: z.literal('conversation') }).strict(),
  z.object({ id: z.string().min(1).max(128), kind: z.literal('space') }).strict(),
])

const taskSidebarConfigSchema = z.object({
  collapsed: z.boolean().default(false),
  collapsed_sections: z.array(z.enum(DESKTOP_TASK_SIDEBAR_SECTIONS))
    .max(DESKTOP_TASK_SIDEBAR_SECTIONS.length)
    .refine(sections => new Set(sections).size === sections.length)
    .default([]),
  collapsed_spaces: z.array(z.string().min(1).max(128))
    .max(500)
    .refine(ids => new Set(ids).size === ids.length)
    .default([]),
  width: z.number().int().min(0).max(10_000).optional(),
}).passthrough().default({
  collapsed: false,
  collapsed_sections: [],
  collapsed_spaces: [],
})

const desktopConfigSchema = z.object({
  feature_discovery: featureDiscoverySchema.default(EMPTY_FEATURE_DISCOVERY),
  feature_announcements_enabled: z.boolean().default(true),
  onboarding_completed: z.boolean().default(true),
  typography: z.object({
    ui_font: typographyPreferencesSchema.shape.uiFont.default(DEFAULT_TYPOGRAPHY.uiFont),
    body_font: typographyPreferencesSchema.shape.bodyFont.default(DEFAULT_TYPOGRAPHY.bodyFont),
    code_font: typographyPreferencesSchema.shape.codeFont.default(DEFAULT_TYPOGRAPHY.codeFont),
    body_size: typographyPreferencesSchema.shape.bodySize.default(DEFAULT_TYPOGRAPHY.bodySize),
  }).passthrough().prefault({}),
  images: imagePreferencesSchema.optional(),
  speech: speechPreferencesSchema.optional(),
  git_executable: z.string().min(1).max(4096).optional(),
  plugin_author: extensionAuthorSchema.default(''),
  background_close_notice_shown: z.boolean().default(false),
  chat: z.object({
    follow_up_behavior: z.enum(['queue', 'steer']).default(DEFAULT_DESKTOP_CHAT_PREFERENCES.followUpBehavior),
    outline_position: z.enum(DESKTOP_CHAT_OUTLINE_POSITIONS).default(DEFAULT_DESKTOP_CHAT_PREFERENCES.outlinePosition),
    reading_width: z.enum(DESKTOP_CHAT_READING_WIDTHS).default(DEFAULT_DESKTOP_CHAT_PREFERENCES.readingWidth),
    paste_text_as_attachment: z.boolean().default(DEFAULT_DESKTOP_CHAT_PREFERENCES.pasteTextAsAttachment),
    chinese_input_triggers: z.boolean().default(DEFAULT_DESKTOP_CHAT_PREFERENCES.chineseInputTriggers),
    deep_search: z.boolean().default(DEFAULT_DESKTOP_CHAT_PREFERENCES.deepSearch),
    permission_mode: z.enum(BUDDY_PERMISSION_MODES).default(DEFAULT_DESKTOP_CHAT_PREFERENCES.permissionMode),
    welcome: z.string().max(64).default(DEFAULT_DESKTOP_CHAT_PREFERENCES.welcome).transform(val => val === 'orchestrating' ? 'writing' : val),
    welcome_items: z.preprocess(migrateWelcomeItems, desktopChatWelcomeItemsSchema.default([...DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS])),
    welcome_enabled: z.boolean().optional(),
    welcome_greeting_enabled: z.boolean().default(DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeGreetingEnabled),
    welcome_companion_enabled: z.boolean().default(DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeCompanionEnabled),
    welcome_companion_image: welcomeCompanionImageSchema.default(DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeCompanionImage),
    welcome_companion_images: welcomeCompanionImagesSchema.default([]),
  }).passthrough().prefault({}),
  context_panel_mode: z.enum(['task', 'space', 'independent']).default('task'),
  context_panel_global: z.boolean().default(false),
  context_panel_auto_collapse: z.boolean().default(false),
  keybindings: keybindingsSchema.default({}),
  task_sidebar_pinned_items: z.array(taskSidebarPinnedItemSchema)
    .max(500)
    .refine(items => new Set(items.map(item => `${item.kind}:${item.id}`)).size === items.length)
    .default([]),
  task_sidebar: taskSidebarConfigSchema,
  profile: z.object({
    user_name: z.string().max(30).default(''),
    device_name: z.string().max(30).default(''),
    avatar: z.string().max(DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH).default(''),
  }).passthrough().default({
    user_name: '',
    device_name: '',
    avatar: '',
  }),
  developer_tools_enabled: z.boolean().default(false),
  language: z.enum(['zh-CN', 'en-US']).default('zh-CN'),
  exit_behavior: desktopExitBehaviorSchema.default(DEFAULT_DESKTOP_EXIT_BEHAVIOR),
  launch_at_login: z.boolean().default(false),
  notifications_enabled: z.boolean().default(true),
  notification_sound: notificationSoundPreferencesSchema.prefault({}),
  subtask_notifications_enabled: z.boolean().default(true),
  update_notifications_enabled: z.boolean().default(true),
  auto_download_updates: z.boolean().default(true),
  incremental_updates: z.boolean().default(true),
  update_channel: desktopUpdateChannelSchema.default('stable'),
  local_backup_limit: localBackupLimitSchema.default(DEFAULT_LOCAL_BACKUP_LIMIT),
  notify_when_focused: z.boolean().default(false),
  sidebar_collapsed: z.boolean().default(false),
  navigation_layout: z.enum(DESKTOP_NAVIGATION_LAYOUTS).default('full'),
  file_icon_theme: fileIconPreferenceSchema.default({ id: BUILTIN_FILE_ICON_THEME }),
  theme: z.union([themePreferenceSchema, legacyThemePreferenceSchema, z.enum(['system', 'light', 'dark'])]).default('system'),
  accent_color: z.enum(DESKTOP_ACCENT_COLORS).default('default'),
}).passthrough().default({
  feature_discovery: EMPTY_FEATURE_DISCOVERY,
  feature_announcements_enabled: true,
  onboarding_completed: true,
  background_close_notice_shown: false,
  typography: { ui_font: '', body_font: '', code_font: '', body_size: DEFAULT_TYPOGRAPHY.bodySize },
  plugin_author: '',
  chat: {
    follow_up_behavior: DEFAULT_DESKTOP_CHAT_PREFERENCES.followUpBehavior,
    outline_position: DEFAULT_DESKTOP_CHAT_PREFERENCES.outlinePosition,
    reading_width: DEFAULT_DESKTOP_CHAT_PREFERENCES.readingWidth,
    paste_text_as_attachment: DEFAULT_DESKTOP_CHAT_PREFERENCES.pasteTextAsAttachment,
    chinese_input_triggers: DEFAULT_DESKTOP_CHAT_PREFERENCES.chineseInputTriggers,
    deep_search: DEFAULT_DESKTOP_CHAT_PREFERENCES.deepSearch,
    permission_mode: DEFAULT_DESKTOP_CHAT_PREFERENCES.permissionMode,
    welcome: DEFAULT_DESKTOP_CHAT_PREFERENCES.welcome,
    welcome_items: [...DEFAULT_DESKTOP_CHAT_WELCOME_ITEMS],
    welcome_enabled: DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeEnabled,
    welcome_greeting_enabled: DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeGreetingEnabled,
    welcome_companion_enabled: DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeCompanionEnabled,
    welcome_companion_image: DEFAULT_DESKTOP_CHAT_PREFERENCES.welcomeCompanionImage,
    welcome_companion_images: [],
  },
  context_panel_mode: 'task',
  context_panel_global: false,
  context_panel_auto_collapse: false,
  keybindings: {},
  task_sidebar_pinned_items: [],
  task_sidebar: { collapsed: false, collapsed_sections: [], collapsed_spaces: [] },
  profile: { user_name: '', device_name: '', avatar: '' },
  developer_tools_enabled: false,
  language: 'zh-CN',
  exit_behavior: DEFAULT_DESKTOP_EXIT_BEHAVIOR,
  launch_at_login: false,
  notifications_enabled: true,
  notification_sound: DEFAULT_NOTIFICATION_SOUND_PREFERENCES,
  subtask_notifications_enabled: true,
  update_notifications_enabled: true,
  auto_download_updates: true,
  incremental_updates: true,
  update_channel: 'stable',
  local_backup_limit: DEFAULT_LOCAL_BACKUP_LIMIT,
  notify_when_focused: false,
  sidebar_collapsed: false,
  navigation_layout: 'full',
  file_icon_theme: { id: BUILTIN_FILE_ICON_THEME },
  theme: 'system',
  accent_color: 'default',
})

const lexoraConfigFileSchema = z.object({
  runtime: z.object({
    cache_warming: runtimePreferencesSchema.shape.cacheWarming.default(DEFAULT_RUNTIME_PREFERENCES.cacheWarming),
    codemode: z.preprocess(value => typeof value === 'boolean' ? value ? 'on' : 'off' : value, runtimePreferencesSchema.shape.codemode.default(DEFAULT_RUNTIME_PREFERENCES.codemode)),
    codemode_worker_limit: runtimePreferencesSchema.shape.codemodeWorkerLimit.default(DEFAULT_RUNTIME_PREFERENCES.codemodeWorkerLimit),
    codemode_overflow: runtimePreferencesSchema.shape.codemodeOverflow.default(DEFAULT_RUNTIME_PREFERENCES.codemodeOverflow),
    codemode_classifier_model: z.object({
      provider_id: z.string().min(1),
      model_id: z.string().min(1),
    }).strict().nullable().default(null),
    codemode_text_model: z.object({
      provider_id: z.string().min(1),
      model_id: z.string().min(1),
    }).strict().nullable().default(null),
    codemode_model_concurrency: runtimePreferencesSchema.shape.codemodeModelConcurrency.default(DEFAULT_RUNTIME_PREFERENCES.codemodeModelConcurrency),
    model_retry_limit: runtimePreferencesSchema.shape.modelRetryLimit.default(DEFAULT_RUNTIME_PREFERENCES.modelRetryLimit),
  }).passthrough().prefault({}),
  browser: z.object({
    link_opening: browserPreferencesSchema.shape.linkOpening.default(DEFAULT_BROWSER_PREFERENCES.linkOpening),
    screenshot_destination: browserPreferencesSchema.shape.screenshotDestination.default(DEFAULT_BROWSER_PREFERENCES.screenshotDestination),
    download_directory: browserPreferencesSchema.shape.downloadDirectory.default(DEFAULT_BROWSER_PREFERENCES.downloadDirectory),
    ask_download_location: browserPreferencesSchema.shape.askDownloadLocation.default(DEFAULT_BROWSER_PREFERENCES.askDownloadLocation),
    notify_download_complete: browserPreferencesSchema.shape.notifyDownloadComplete.default(DEFAULT_BROWSER_PREFERENCES.notifyDownloadComplete),
    default_zoom_factor: browserPreferencesSchema.shape.defaultZoomFactor.default(DEFAULT_BROWSER_PREFERENCES.defaultZoomFactor),
    freeze_background: browserPreferencesSchema.shape.freezeBackground.default(DEFAULT_BROWSER_PREFERENCES.freezeBackground),
    freeze_foreground: browserPreferencesSchema.shape.freezeForeground.default(DEFAULT_BROWSER_PREFERENCES.freezeForeground),
    freeze_delay_seconds: browserPreferencesSchema.shape.freezeDelaySeconds.default(DEFAULT_BROWSER_PREFERENCES.freezeDelaySeconds),
    network_permissions: browserPreferencesSchema.shape.networkPermissions,
  }).passthrough().prefault({}),
  proxy: proxySettingsSchema.default(DEFAULT_PROXY_SETTINGS),
  downloads: downloadSettingsSchema.prefault({}),
  desktop: desktopConfigSchema,
}).passthrough()

export class LexoraConfigError extends Error {
  readonly code = 'INVALID_CONFIG'

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LexoraConfigError'
  }
}

export type LexoraConfigChange = {
  readonly revision: number
  readonly operationId: string
  readonly groups: readonly (keyof LexoraConfig)[]
} & ({ readonly kind: 'committed', readonly config: EventSnapshot<LexoraConfig> } | { readonly kind: 'applied' | 'apply-failed' | 'commit-failed' | 'rolled-back' | 'rollback-failed' | 'cleanup-failed' })

export class LexoraConfigStore {
  readonly #changes = new Emitter<LexoraConfigChange>(() => console.error('CONFIG_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  #revision = 0
  #persisted: LexoraConfig | null = null
  #applied: LexoraConfig | null = null
  #disposing: Promise<void> | undefined
  readonly #configPath: string
  #writeQueue: Promise<void> = Promise.resolve()

  constructor(options: { configPath: string }) {
    this.#configPath = options.configPath
  }

  async read(): Promise<LexoraConfig> {
    const config = decodeConfig(await this.#readFile())
    this.#persisted = structuredClone(config)
    return config
  }

  initializeExitBehavior(): Promise<LexoraConfig> {
    return runProfileWrite(dirname(this.#configPath), () => this.#initializeExitBehavior())
  }

  #initializeExitBehavior(): Promise<LexoraConfig> {
    const operation = this.#writeQueue.then(async () => {
      const raw = await this.#readFile() as Record<string, unknown>
      const config = decodeConfig(raw)
      const desktop = raw.desktop as Record<string, unknown> | undefined
      if (desktop?.exit_behavior === undefined)
        await this.#write({ ...raw, desktop: { ...desktop, exit_behavior: DEFAULT_DESKTOP_EXIT_BEHAVIOR } }, () => {}, () => {})
      this.#persisted = structuredClone(config)
      return config
    })
    this.#writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  get snapshot() { return copyEventSnapshot({ revision: this.#revision, persisted: this.#persisted, applied: this.#applied }) }

  update(patch: LexoraConfigPatch, apply?: (config: LexoraConfig) => Promise<void> | void, assertCurrent: () => void = () => {}): Promise<LexoraConfig> {
    const input = structuredClone(patch)
    return this.#update(current => mergeConfig(current, input), apply, assertCurrent)
  }

  allowNetworkPermission(host: string, operation: NetworkOperation, assertCurrent: () => void): Promise<LexoraConfig> {
    return this.#update(current => mergeConfig(current, {
      browser: { networkPermissions: upsertNetworkPermission(current.browser.networkPermissions, host, operation) },
    }), undefined, assertCurrent)
  }

  addNotificationSound(asset: NotificationSoundAsset, apply: (config: LexoraConfig) => Promise<void> | void): Promise<LexoraConfig> {
    const input = notificationSoundAssetSchema.parse(asset)
    return this.#update(current => ({
      ...current,
      desktop: {
        ...current.desktop,
        notificationSound: notificationSoundPreferencesSchema.parse({
          ...current.desktop.notificationSound,
          sounds: [...current.desktop.notificationSound.sounds, input],
        }),
      },
    }), apply, () => {})
  }

  removeNotificationSound(id: string, apply: (config: LexoraConfig) => Promise<void> | void): Promise<LexoraConfig> {
    const selectedId = notificationSoundAssetIdSchema.parse(id)
    return this.#update((current) => {
      const sound = current.desktop.notificationSound
      return {
        ...current,
        desktop: {
          ...current.desktop,
          notificationSound: {
            ...sound,
            selected: sound.selected === selectedId ? 'system' : sound.selected,
            sounds: sound.sounds.filter(asset => asset.id !== selectedId),
          },
        },
      }
    }, apply, () => {})
  }

  updateGitExecutable(executable: string | undefined, apply: (config: LexoraConfig) => Promise<void>) {
    return this.#update(current => ({ ...current, desktop: { ...current.desktop, gitExecutable: executable } }), apply, () => {})
  }

  updateImages(transform: (current: ImagePreferences) => ImagePreferences, apply?: (config: LexoraConfig) => Promise<void> | void): Promise<LexoraConfig> {
    return this.#update(current => ({ ...current, desktop: { ...current.desktop, images: imagePreferencesSchema.parse(transform(current.desktop.images ?? {})) } }), apply, () => {})
  }

  #update(transform: (current: LexoraConfig) => LexoraConfig, apply: ((config: LexoraConfig) => Promise<void> | void) | undefined, assertCurrent: () => void): Promise<LexoraConfig> {
    return runProfileWrite(dirname(this.#configPath), () => this.#updateWritable(transform, apply, assertCurrent))
  }

  #updateWritable(transform: (current: LexoraConfig) => LexoraConfig, apply: ((config: LexoraConfig) => Promise<void> | void) | undefined, assertCurrent: () => void): Promise<LexoraConfig> {
    if (this.#disposing)
      return Promise.reject(new Error('CONFIG_STORE_STOPPED'))
    const operation = this.#writeQueue.then(async () => {
      assertCurrent()
      const file = await this.#readFile()
      const current = decodeConfig(file)
      const next = transform(current)
      const groups = (Object.keys(next) as (keyof LexoraConfig)[]).filter(group => JSON.stringify(current[group]) !== JSON.stringify(next[group]))
      const operationId = randomUUID()
      const publish = (kind: Exclude<LexoraConfigChange['kind'], 'committed'>) => this.#changes.fire(copyEventSnapshot({ kind, revision: ++this.#revision, operationId, groups }))
      this.#persisted = structuredClone(current)
      let committed = false
      let applying = true
      try {
        if (apply) {
          await apply(structuredClone(next))
          this.#applied = structuredClone(next)
          publish('applied')
        }
        applying = false
        await this.#write(mergeConfigFile(file, next), () => {
          committed = true
          this.#persisted = structuredClone(next)
          this.#changes.fire(copyEventSnapshot({ kind: 'committed', revision: ++this.#revision, operationId, groups, config: next }))
        }, assertCurrent)
      }
      catch (error) {
        if (committed) {
          publish('cleanup-failed')
          throw error
        }
        this.#applied = applying ? null : this.#applied
        publish(applying ? 'apply-failed' : 'commit-failed')
        if (apply) {
          try {
            await apply(structuredClone(current))
            this.#applied = structuredClone(current)
            publish('rolled-back')
          }
          catch (rollbackError) {
            this.#applied = null
            publish('rollback-failed')
            throw new AggregateError([error, rollbackError], 'CONFIG_ROLLBACK_FAILED')
          }
        }
        throw error
      }
      return next
    })

    this.#writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  dispose(): Promise<void> {
    this.#disposing ??= this.#writeQueue.then(() => this.#changes.dispose())
    return this.#disposing
  }

  async #readFile(): Promise<unknown> {
    let content: string

    try {
      content = await readFile(this.#configPath, 'utf8')
    }
    catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT')
        return {}

      throw error
    }

    try {
      return content.trim() ? parse(content) : {}
    }
    catch (error) {
      throw createConfigError(error)
    }
  }

  async #write(config: Record<string, unknown>, committed: () => void, assertCurrent: () => void): Promise<void> {
    const parent = dirname(this.#configPath)
    const temporaryPath = `${this.#configPath}.${process.pid}.${randomUUID()}.tmp`
    const content = stringify(config)

    await mkdir(parent, { mode: 0o700, recursive: true })

    try {
      const handle = await open(temporaryPath, 'wx', 0o600)
      try {
        await handle.writeFile(content, 'utf8')
        await handle.sync()
      }
      finally {
        await handle.close()
      }

      await chmod(temporaryPath, 0o600)
      assertCurrent()
      await rename(temporaryPath, this.#configPath)
      committed()
    }
    finally {
      await rm(temporaryPath, { force: true })
    }
  }
}

function decodeConfig(value: unknown): LexoraConfig {
  let config: z.infer<typeof lexoraConfigFileSchema>

  try {
    config = lexoraConfigFileSchema.parse(value)
  }
  catch (error) {
    throw createConfigError(error)
  }

  return {
    runtime: { cacheWarming: config.runtime.cache_warming, codemode: config.runtime.codemode, modelRetryLimit: config.runtime.model_retry_limit, codemodeWorkerLimit: config.runtime.codemode_worker_limit, codemodeOverflow: config.runtime.codemode_overflow, codemodeClassifierModel: config.runtime.codemode_classifier_model ? { providerId: config.runtime.codemode_classifier_model.provider_id, modelId: config.runtime.codemode_classifier_model.model_id } : null, codemodeTextModel: config.runtime.codemode_text_model ? { providerId: config.runtime.codemode_text_model.provider_id, modelId: config.runtime.codemode_text_model.model_id } : null, codemodeModelConcurrency: config.runtime.codemode_model_concurrency },
    browser: {
      linkOpening: config.browser.link_opening,
      screenshotDestination: config.browser.screenshot_destination,
      downloadDirectory: config.browser.download_directory,
      askDownloadLocation: config.browser.ask_download_location,
      notifyDownloadComplete: config.browser.notify_download_complete,
      defaultZoomFactor: config.browser.default_zoom_factor,
      freezeBackground: config.browser.freeze_background,
      freezeForeground: config.browser.freeze_foreground,
      freezeDelaySeconds: config.browser.freeze_delay_seconds,
      networkPermissions: config.browser.network_permissions,
    },
    proxy: config.proxy,
    downloads: config.downloads,
    desktop: {
      featureDiscovery: config.desktop.feature_discovery,
      featureAnnouncementsEnabled: config.desktop.feature_announcements_enabled,
      onboardingCompleted: config.desktop.onboarding_completed,
      backgroundCloseNoticeShown: config.desktop.background_close_notice_shown,
      images: config.desktop.images,
      speech: config.desktop.speech,
      gitExecutable: config.desktop.git_executable,
      pluginAuthor: config.desktop.plugin_author,
      chat: {
        outlinePosition: config.desktop.chat.outline_position,
        readingWidth: config.desktop.chat.reading_width,
        pasteTextAsAttachment: config.desktop.chat.paste_text_as_attachment,
        chineseInputTriggers: config.desktop.chat.chinese_input_triggers,
        deepSearch: config.desktop.chat.deep_search,
        followUpBehavior: config.desktop.chat.follow_up_behavior,
        permissionMode: config.desktop.chat.permission_mode,
        welcome: normalizeDesktopChatWelcomePreference(config.desktop.chat.welcome, config.desktop.chat.welcome_items),
        welcomeItems: config.desktop.chat.welcome_items,
        welcomeEnabled: config.desktop.chat.welcome_enabled ?? config.desktop.chat.welcome !== 'none',
        welcomeGreetingEnabled: config.desktop.chat.welcome_greeting_enabled,
        welcomeCompanionEnabled: config.desktop.chat.welcome_companion_enabled,
        welcomeCompanionImage: config.desktop.chat.welcome_companion_image,
        welcomeCompanionImages: normalizeWelcomeCompanionImages(config.desktop.chat.welcome_companion_images, config.desktop.chat.welcome_companion_image),
      },
      contextPanelMode: config.desktop.context_panel_mode,
      contextPanelGlobal: config.desktop.context_panel_global,
      contextPanelAutoCollapse: config.desktop.context_panel_auto_collapse,
      keybindings: config.desktop.keybindings,
      taskSidebarPinnedItems: config.desktop.task_sidebar_pinned_items,
      taskSidebar: {
        collapsed: config.desktop.task_sidebar.collapsed,
        collapsedSections: config.desktop.task_sidebar.collapsed_sections,
        collapsedSpaces: config.desktop.task_sidebar.collapsed_spaces,
        width: config.desktop.task_sidebar.width ?? null,
      },
      profile: {
        userName: config.desktop.profile.user_name,
        deviceName: config.desktop.profile.device_name,
        avatar: config.desktop.profile.avatar,
      },
      developerToolsEnabled: config.desktop.developer_tools_enabled,
      language: config.desktop.language,
      exitBehavior: config.desktop.exit_behavior,
      launchAtLogin: config.desktop.launch_at_login,
      notificationsEnabled: config.desktop.notifications_enabled,
      notificationSound: config.desktop.notification_sound,
      subtaskNotificationsEnabled: config.desktop.subtask_notifications_enabled,
      updateNotificationsEnabled: config.desktop.update_notifications_enabled,
      autoDownloadUpdates: config.desktop.auto_download_updates,
      incrementalUpdates: config.desktop.incremental_updates,
      updateChannel: config.desktop.update_channel,
      localBackupLimit: config.desktop.local_backup_limit,
      notifyWhenFocused: config.desktop.notify_when_focused,
      sidebarCollapsed: config.desktop.sidebar_collapsed,
      navigationLayout: config.desktop.navigation_layout,
      fileIconTheme: config.desktop.file_icon_theme,
      theme: migrateThemePreference(config.desktop.theme, config.desktop.accent_color),
      typography: {
        uiFont: config.desktop.typography.ui_font,
        bodyFont: config.desktop.typography.body_font,
        codeFont: config.desktop.typography.code_font,
        bodySize: config.desktop.typography.body_size,
      },
    },
  }
}

function encodeConfig(config: LexoraConfig) {
  return {
    runtime: { cache_warming: config.runtime.cacheWarming, codemode: config.runtime.codemode, model_retry_limit: config.runtime.modelRetryLimit, codemode_worker_limit: config.runtime.codemodeWorkerLimit, codemode_overflow: config.runtime.codemodeOverflow, codemode_classifier_model: config.runtime.codemodeClassifierModel ? { provider_id: config.runtime.codemodeClassifierModel.providerId, model_id: config.runtime.codemodeClassifierModel.modelId } : null, codemode_text_model: config.runtime.codemodeTextModel ? { provider_id: config.runtime.codemodeTextModel.providerId, model_id: config.runtime.codemodeTextModel.modelId } : null, codemode_model_concurrency: config.runtime.codemodeModelConcurrency },
    browser: {
      link_opening: config.browser.linkOpening,
      screenshot_destination: config.browser.screenshotDestination,
      download_directory: config.browser.downloadDirectory,
      ask_download_location: config.browser.askDownloadLocation,
      notify_download_complete: config.browser.notifyDownloadComplete,
      default_zoom_factor: config.browser.defaultZoomFactor,
      freeze_background: config.browser.freezeBackground,
      freeze_foreground: config.browser.freezeForeground,
      freeze_delay_seconds: config.browser.freezeDelaySeconds,
      network_permissions: config.browser.networkPermissions,
    },
    proxy: config.proxy,
    downloads: config.downloads,
    desktop: {
      feature_discovery: config.desktop.featureDiscovery,
      feature_announcements_enabled: config.desktop.featureAnnouncementsEnabled,
      onboarding_completed: config.desktop.onboardingCompleted,
      background_close_notice_shown: config.desktop.backgroundCloseNoticeShown,
      images: config.desktop.images,
      speech: config.desktop.speech,
      git_executable: config.desktop.gitExecutable,
      plugin_author: config.desktop.pluginAuthor,
      chat: {
        outline_position: config.desktop.chat.outlinePosition,
        reading_width: config.desktop.chat.readingWidth,
        paste_text_as_attachment: config.desktop.chat.pasteTextAsAttachment,
        chinese_input_triggers: config.desktop.chat.chineseInputTriggers,
        deep_search: config.desktop.chat.deepSearch,
        follow_up_behavior: config.desktop.chat.followUpBehavior,
        permission_mode: config.desktop.chat.permissionMode,
        welcome: config.desktop.chat.welcome,
        welcome_items: config.desktop.chat.welcomeItems,
        welcome_enabled: config.desktop.chat.welcomeEnabled,
        welcome_greeting_enabled: config.desktop.chat.welcomeGreetingEnabled,
        welcome_companion_enabled: config.desktop.chat.welcomeCompanionEnabled,
        welcome_companion_image: config.desktop.chat.welcomeCompanionImage,
        welcome_companion_images: config.desktop.chat.welcomeCompanionImages,
      },
      context_panel_mode: config.desktop.contextPanelMode,
      context_panel_global: config.desktop.contextPanelGlobal,
      context_panel_auto_collapse: config.desktop.contextPanelAutoCollapse,
      keybindings: config.desktop.keybindings,
      task_sidebar_pinned_items: config.desktop.taskSidebarPinnedItems,
      task_sidebar: {
        collapsed: config.desktop.taskSidebar.collapsed,
        collapsed_sections: config.desktop.taskSidebar.collapsedSections,
        collapsed_spaces: config.desktop.taskSidebar.collapsedSpaces,
        ...(config.desktop.taskSidebar.width === null ? {} : { width: config.desktop.taskSidebar.width }),
      },
      profile: {
        user_name: config.desktop.profile.userName,
        device_name: config.desktop.profile.deviceName,
        avatar: config.desktop.profile.avatar,
      },
      developer_tools_enabled: config.desktop.developerToolsEnabled,
      language: config.desktop.language,
      exit_behavior: config.desktop.exitBehavior,
      launch_at_login: config.desktop.launchAtLogin,
      notifications_enabled: config.desktop.notificationsEnabled,
      notification_sound: config.desktop.notificationSound,
      subtask_notifications_enabled: config.desktop.subtaskNotificationsEnabled,
      update_notifications_enabled: config.desktop.updateNotificationsEnabled,
      auto_download_updates: config.desktop.autoDownloadUpdates,
      incremental_updates: config.desktop.incrementalUpdates,
      update_channel: config.desktop.updateChannel,
      local_backup_limit: config.desktop.localBackupLimit,
      notify_when_focused: config.desktop.notifyWhenFocused,
      sidebar_collapsed: config.desktop.sidebarCollapsed,
      navigation_layout: config.desktop.navigationLayout,
      file_icon_theme: config.desktop.fileIconTheme,
      theme: config.desktop.theme,
      typography: {
        ui_font: config.desktop.typography.uiFont,
        body_font: config.desktop.typography.bodyFont,
        code_font: config.desktop.typography.codeFont,
        body_size: config.desktop.typography.bodySize,
      },
    },
  }
}

function normalizeWelcomeCompanionImages(images: readonly string[], selected: string): string[] {
  return [...new Set(isWelcomeCompanionImageDataUrl(selected) ? [...images, selected] : images)]
}

function mergeConfig(current: LexoraConfig, patch: LexoraConfigPatch): LexoraConfig {
  const welcomeItems = desktopChatWelcomeItemsSchema.parse(patch.desktop?.chat?.welcomeItems ?? current.desktop.chat.welcomeItems)
  const welcomeCompanionImage = welcomeCompanionImageSchema.parse(patch.desktop?.chat?.welcomeCompanionImage ?? current.desktop.chat.welcomeCompanionImage)
  const welcomeCompanionImages = welcomeCompanionImagesSchema.parse(patch.desktop?.chat?.welcomeCompanionImages === undefined
    ? current.desktop.chat.welcomeCompanionImages
    : patch.desktop.chat.welcomeCompanionImages)
  return {
    runtime: runtimePreferencesSchema.parse({ ...current.runtime, ...patch.runtime }),
    browser: browserPreferencesSchema.parse({ ...current.browser, ...patch.browser }),
    proxy: proxySettingsSchema.parse(patch.proxy ?? current.proxy),
    downloads: downloadSettingsSchema.parse({ ...current.downloads, ...patch.downloads }),
    desktop: {
      ...current.desktop,
      ...patch.desktop,
      featureDiscovery: featureDiscoverySchema.parse(patch.desktop?.featureDiscovery ?? current.desktop.featureDiscovery),
      localBackupLimit: localBackupLimitSchema.parse(patch.desktop?.localBackupLimit ?? current.desktop.localBackupLimit),
      updateChannel: desktopUpdateChannelSchema.parse(patch.desktop?.updateChannel ?? current.desktop.updateChannel),
      notificationSound: notificationSoundPreferencesSchema.parse({
        ...current.desktop.notificationSound,
        ...notificationSoundPreferencesPatchSchema.parse(patch.desktop?.notificationSound ?? {}),
      }),
      navigationLayout: z.enum(DESKTOP_NAVIGATION_LAYOUTS).parse(patch.desktop?.navigationLayout ?? current.desktop.navigationLayout),
      fileIconTheme: fileIconPreferenceSchema.parse(patch.desktop?.fileIconTheme ?? current.desktop.fileIconTheme),
      theme: themePreferenceSchema.parse(patch.desktop?.theme ?? current.desktop.theme),
      typography: typographyPreferencesSchema.parse({ ...current.desktop.typography, ...patch.desktop?.typography }),
      images: imagePreferencesSchema.parse(patch.desktop?.images ?? current.desktop.images ?? {}),
      speech: speechPreferencesSchema.parse({ ...current.desktop.speech, ...patch.desktop?.speech }),
      pluginAuthor: extensionAuthorSchema.parse(patch.desktop?.pluginAuthor ?? current.desktop.pluginAuthor),
      chat: {
        ...current.desktop.chat,
        ...patch.desktop?.chat,
        welcomeItems,
        welcomeCompanionImage,
        welcomeCompanionImages: normalizeWelcomeCompanionImages(welcomeCompanionImages, welcomeCompanionImage),
        welcome: normalizeDesktopChatWelcomePreference(patch.desktop?.chat?.welcome ?? current.desktop.chat.welcome, welcomeItems),
        followUpBehavior: z.enum(['queue', 'steer']).parse(patch.desktop?.chat?.followUpBehavior ?? current.desktop.chat.followUpBehavior),
        readingWidth: z.enum(DESKTOP_CHAT_READING_WIDTHS).parse(patch.desktop?.chat?.readingWidth ?? current.desktop.chat.readingWidth),
        permissionMode: z.enum(BUDDY_PERMISSION_MODES).parse(
          patch.desktop?.chat?.permissionMode ?? current.desktop.chat.permissionMode,
        ),
      },
      keybindings: keybindingsSchema.parse(patch.desktop?.keybindings ?? current.desktop.keybindings),
      taskSidebar: {
        ...current.desktop.taskSidebar,
        ...patch.desktop?.taskSidebar,
      },
      profile: {
        ...current.desktop.profile,
        ...patch.desktop?.profile,
      },
    },
  }
}

function mergeConfigFile(file: unknown, config: LexoraConfig): Record<string, unknown> {
  const root = asRecord(file)
  const desktop = asRecord(root.desktop)
  const encoded = encodeConfig(config)
  const nextDesktop: Record<string, unknown> = {
    ...desktop,
    ...encoded.desktop,
    typography: { ...asRecord(desktop.typography), ...encoded.desktop.typography },
    chat: {
      ...asRecord(desktop.chat),
      ...asRecord(encoded.desktop.chat),
    },
    task_sidebar: {
      ...asRecord(desktop.task_sidebar),
      ...asRecord(encoded.desktop.task_sidebar),
    },
    profile: {
      ...asRecord(desktop.profile),
      ...asRecord(encoded.desktop.profile),
    },
  }
  delete nextDesktop.accent_color
  delete nextDesktop.chat_sidebar_section_order
  delete nextDesktop.chat_sidebar_pinned_items
  const next: Record<string, unknown> = {
    ...root,
    runtime: { ...asRecord(root.runtime), ...encoded.runtime },
    browser: { ...asRecord(root.browser), ...encoded.browser },
    proxy: encoded.proxy,
    downloads: encoded.downloads,
    desktop: nextDesktop,
  }
  delete next.agent
  return next
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function createConfigError(error: unknown): LexoraConfigError {
  const message = isZodError(error)
    ? error.issues.map(issue => `${issue.path.join('.') || 'config'}: ${issue.message}`).join('; ')
    : error instanceof Error ? error.message : 'Invalid Lexora configuration'

  return new LexoraConfigError(message, { cause: error })
}

function isZodError(error: unknown): error is ZodError {
  return error instanceof z.ZodError
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
