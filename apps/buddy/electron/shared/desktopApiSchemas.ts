import type { LexoraConfigPatch, TaskAttentionColor } from './desktopApi'
import { z } from 'zod'
import { browserPreferencesPatchSchema } from '../../shared/browser/browserPreferences'
import { DESKTOP_NAVIGATION_LAYOUTS } from '../../shared/desktopNavigationLayout'
import { extensionAuthorSchema } from '../../shared/extensions/extensionIdentity'
import { fileIconPreferenceSchema } from '../../shared/icons/fileIconTheme'
import { imagePreferencesSchema } from '../../shared/images/imagePreferences'
import { desktopExitBehaviorSchema } from '../../shared/lifecycle/exitBehavior'
import { downloadSettingsSchema } from '../../shared/network/downloadSettings'
import { proxySettingsSchema } from '../../shared/network/proxySettings'
import { notificationSoundPreferencesPatchSchema } from '../../shared/notifications/notificationSound'
import { featureDiscoverySchema } from '../../shared/onboarding/featureDiscovery'
import { BUDDY_PERMISSION_MODES } from '../../shared/permissions/permissionMode'
import { runtimePreferencesSchema } from '../../shared/runtime/runtimePreferences'
import { keybindingsSchema } from '../../shared/shortcuts/keybindingSchema'
import { speechPreferencesSchema } from '../../shared/speech/speechApi'
import { localBackupLimitSchema } from '../../shared/storage/backupRetention'
import { themePreferenceSchema } from '../../shared/theme/themePreferences'
import { typographyPreferencesSchema } from '../../shared/typography/typographyPreferences'
import {
  DESKTOP_CHAT_OUTLINE_POSITIONS,
  DESKTOP_CHAT_READING_WIDTHS,
  DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH,
  DESKTOP_TASK_SIDEBAR_SECTIONS,
  TASK_ATTENTION_COLOR_TOKENS,
} from './desktopApi'
import { DESKTOP_CHAT_WELCOME_MAX_ITEMS, DESKTOP_CHAT_WELCOME_MAX_LENGTH, DESKTOP_CHAT_WELCOME_VARIANT_IDS } from './desktopChatWelcome'
import { desktopUpdateChannelSchema } from './desktopUpdates'
import { isLexoraReleaseUrl } from './productLinks'
import { welcomeCompanionImageSchema, welcomeCompanionImagesSchema } from './welcomeCompanionImage'

const taskSidebarPinnedItemSchema = z.discriminatedUnion('kind', [
  z.object({ id: z.string().min(1).max(128), kind: z.literal('conversation') }).strict(),
  z.object({ id: z.string().min(1).max(128), kind: z.literal('space') }).strict(),
])

const taskSidebarPinnedItemsSchema = z.array(taskSidebarPinnedItemSchema)
  .max(500)
  .refine(items => new Set(items.map(item => `${item.kind}:${item.id}`)).size === items.length)

const taskSidebarCollapsedSectionsSchema = z.array(z.enum(DESKTOP_TASK_SIDEBAR_SECTIONS))
  .max(DESKTOP_TASK_SIDEBAR_SECTIONS.length)
  .refine(sections => new Set(sections).size === sections.length)

const taskSidebarCollapsedSpacesSchema = z.array(z.string().min(1).max(128))
  .max(500)
  .refine(ids => new Set(ids).size === ids.length)

const taskSidebarWidthSchema = z.number().int().min(0).max(10_000).nullable()

const taskSidebarPreferencesSchema = z.object({
  collapsed: z.boolean().optional(),
  collapsedSections: taskSidebarCollapsedSectionsSchema.optional(),
  collapsedSpaces: taskSidebarCollapsedSpacesSchema.optional(),
  width: taskSidebarWidthSchema.optional(),
}).strict()

/** Theme palette token or a custom `#rrggbb`; stored and compared in lower case. */
export const taskAttentionColorSchema = z.union([
  z.enum(TASK_ATTENTION_COLOR_TOKENS),
  z.string().regex(/^#[0-9a-f]{6}$/i),
]).transform((value): TaskAttentionColor => value.toLowerCase() as TaskAttentionColor)

const taskAttentionEntryPatchSchema = z.object({
  enabled: z.boolean().optional(),
  color: taskAttentionColorSchema.optional(),
}).strict()

const taskAttentionPatchSchema = z.object({
  approval: taskAttentionEntryPatchSchema.optional(),
  answer: taskAttentionEntryPatchSchema.optional(),
  unread_completed: taskAttentionEntryPatchSchema.optional(),
  unread_failed: taskAttentionEntryPatchSchema.optional(),
  spaceMerge: z.boolean().optional(),
}).strict()

const desktopUserProfilePatchSchema = z.object({
  userName: z.string().max(30).optional(),
  deviceName: z.string().max(30).optional(),
  avatar: z.string().max(DESKTOP_PROFILE_AVATAR_MAX_DATA_URL_LENGTH).optional(),
}).strict()

export const feedbackIssueInputSchema = z.object({
  feedback: z.string().max(4_000),
}).strict()

export const clipboardWriteTextInputSchema = z.object({
  text: z.string(),
  html: z.string().max(4 * 1024 * 1024).optional(),
}).strict()

export const releasePageInputSchema = z.object({
  url: z.url().refine(isLexoraReleaseUrl),
}).strict()

export const desktopChatWelcomeItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), id: z.enum(DESKTOP_CHAT_WELCOME_VARIANT_IDS) }).strict(),
  z.object({
    kind: z.literal('custom'),
    id: z.string().trim().min(1).max(64).refine(id => !['none', 'random', 'orchestrating', ...DESKTOP_CHAT_WELCOME_VARIANT_IDS].includes(id)),
    text: z.string().trim().min(1).max(DESKTOP_CHAT_WELCOME_MAX_LENGTH),
  }).strict(),
])
export const desktopChatWelcomeItemsSchema = z.array(desktopChatWelcomeItemSchema)
  .max(DESKTOP_CHAT_WELCOME_MAX_ITEMS)
  .refine(items => new Set(items.map(item => item.id)).size === items.length)

export const lexoraConfigPatchSchema: z.ZodType<LexoraConfigPatch> = z.object({
  runtime: runtimePreferencesSchema.partial().optional(),
  browser: browserPreferencesPatchSchema.optional(),
  proxy: proxySettingsSchema.optional(),
  downloads: downloadSettingsSchema.partial().optional(),
  desktop: z.object({
    featureDiscovery: featureDiscoverySchema.optional(),
    featureAnnouncementsEnabled: z.boolean().optional(),
    onboardingCompleted: z.boolean().optional(),
    backgroundCloseNoticeShown: z.boolean().optional(),
    chat: z.object({
      followUpBehavior: z.enum(['queue', 'steer']).optional(),
      outlinePosition: z.enum(DESKTOP_CHAT_OUTLINE_POSITIONS).optional(),
      readingWidth: z.enum(DESKTOP_CHAT_READING_WIDTHS).optional(),
      pasteTextAsAttachment: z.boolean().optional(),
      chineseInputTriggers: z.boolean().optional(),
      deepSearch: z.boolean().optional(),
      permissionMode: z.enum(BUDDY_PERMISSION_MODES).optional(),
      welcome: z.string().trim().min(1).max(64).optional(),
      welcomeItems: desktopChatWelcomeItemsSchema.optional(),
      welcomeEnabled: z.boolean().optional(),
      welcomeGreetingEnabled: z.boolean().optional(),
      welcomeCompanionEnabled: z.boolean().optional(),
      welcomeCompanionImage: welcomeCompanionImageSchema.optional(),
      welcomeCompanionImages: welcomeCompanionImagesSchema.optional(),
      taskAttention: taskAttentionPatchSchema.optional(),
    }).strict().optional(),
    contextPanelMode: z.enum(['task', 'space', 'independent']).optional(),
    contextPanelGlobal: z.boolean().optional(),
    contextPanelAutoCollapse: z.boolean().optional(),
    keybindings: keybindingsSchema.optional(),
    taskSidebarPinnedItems: taskSidebarPinnedItemsSchema.optional(),
    taskSidebar: taskSidebarPreferencesSchema.optional(),
    profile: desktopUserProfilePatchSchema.optional(),
    developerToolsEnabled: z.boolean().optional(),
    images: imagePreferencesSchema.optional(),
    speech: speechPreferencesSchema.optional(),
    pluginAuthor: extensionAuthorSchema.optional(),
    language: z.enum(['zh-CN', 'en-US']).optional(),
    exitBehavior: desktopExitBehaviorSchema.optional(),
    launchAtLogin: z.boolean().optional(),
    notificationsEnabled: z.boolean().optional(),
    notificationSound: notificationSoundPreferencesPatchSchema.optional(),
    subtaskNotificationsEnabled: z.boolean().optional(),
    updateNotificationsEnabled: z.boolean().optional(),
    autoDownloadUpdates: z.boolean().optional(),
    incrementalUpdates: z.boolean().optional(),
    updateChannel: desktopUpdateChannelSchema.optional(),
    localBackupLimit: localBackupLimitSchema.optional(),
    notifyWhenFocused: z.boolean().optional(),
    taskbarFlashEnabled: z.boolean().optional(),
    sidebarCollapsed: z.boolean().optional(),
    navigationLayout: z.enum(DESKTOP_NAVIGATION_LAYOUTS).optional(),
    fileIconTheme: fileIconPreferenceSchema.optional(),
    theme: themePreferenceSchema.optional(),
    typography: typographyPreferencesSchema.partial().optional(),
  }).strict().optional(),
}).strict()

export { browserAttachGuestInputSchema, browserEnsureSessionInputSchema, browserNavigateInputSchema, browserOpenArtifactInputSchema, browserSessionInputSchema, browserSetProfileModeInputSchema, browserSetSurfaceInputSchema, browserSetZoomFactorInputSchema, desktopBrowserGuestDescriptorSchema, desktopBrowserGuestDescriptorsSchema, desktopBrowserStateSchema } from '../../shared/browser/browserDesktopSchemas'
