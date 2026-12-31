<script setup lang="ts">
import type { DesktopShellBindings } from '../shell/desktopShellBindings'
import type { TaskSpaceInput } from '@/modules/tasks/contracts'
import type { LinuxTarget } from '@/modules/tasks/ui'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { resolveComposerMentionBackShortcut, resolveComposerMentionShortcut, resolveComposerMentionTabShortcuts } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { useMessage } from 'naive-ui'
import { computed, h, nextTick, onScopeDispose, provide, shallowRef, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { resolveBuddyLocale, translateBuddy } from '@/i18n/buddyI18n'
import { useProvideAutomationContext } from '@/modules/automations'
import { useProvideBuddiesContext } from '@/modules/buddies'
import { useProvideConnections } from '@/modules/connections'
import { DesktopExtensionFrameHost, DesktopExtensionOverlays, DesktopExtensionReviewHost } from '@/modules/extensions/ui'
import { useProvideFileOpening } from '@/modules/files'
import { fileOperationsKey } from '@/modules/files/ui'
import { useProvideModelsContext } from '@/modules/models'
import { useDesktopOnboarding, useFeatureDiscovery } from '@/modules/onboarding'
import { DesktopRecoveryHost } from '@/modules/operation-recovery/ui'
import { useCloudBackupFeedback, usePluginSettings, useProvideSettingsContext } from '@/modules/settings'
import { useProvideSkillsContext } from '@/modules/skills'
import { DesktopSkillReviewHost } from '@/modules/skills/ui'
import { remoteProgramTarget, sessionReferenceNavigationKey, useProvideTaskEnvironment, useTaskIndex } from '@/modules/tasks'
import { DesktopSpaceDialog, DesktopSpaceIcon, registerTaskProjectionRenderer } from '@/modules/tasks/ui'
import { useProvideDesktopUpdates } from '@/modules/updates'
import { DesktopUpdateHost } from '@/modules/updates/ui'
import { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import DesktopBrowserGuestHost from '@/platform/browser/DesktopBrowserGuestHost.vue'
import { useBrowserGuestHost } from '@/platform/browser/useBrowserGuestHost'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { createRendererDiagnostics, rendererDiagnosticKey } from '@/platform/runtime/RendererDiagnostics'
import { runtimeAvailabilityKey } from '@/platform/runtime/runtimeAvailability'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import { resolveUserProfile } from '@/shared/ui/profile/userProfile'
import { useProvideBrowserDraftAttachmentHost } from '@/shared/ui/selection/browserDraftAttachmentContext'
import ReferenceTargetPicker from '@/shared/ui/selection/ReferenceTargetPicker.vue'
import { workbenchSelectionReferencesKey } from '@/shared/ui/selection/workbenchSelectionReferences'
import { useTaskErrorMessage } from '@/shared/ui/useTaskErrorMessage'
import { useDesktopReadingWidth } from '@/theme/desktopReadingWidth'
import { useDesktopTypography } from '@/theme/desktopTypography'
import { useDesktopTheme } from '@/theme/useDesktopTheme'
import WorkbenchSurfaceHost from '@/workbench/browser/surfaces/WorkbenchSurfaceHost.vue'
import { useDesktopShellState } from '../shell/useDesktopShellState'
import { closeConfirmations } from '../workbench/closeConfirmation'
import { createBrowserDraftAttachmentHost } from '../workbench/createBrowserDraftAttachmentHost'
import DesktopTerminalWindows from '../workbench/DesktopTerminalWindows.vue'
import { desktopWorkbenchKey } from '../workbench/desktopWorkbenchContext'
import { useDesktopKeybindings } from '../workbench/useDesktopKeybindings'
import { useDesktopWorkbench } from '../workbench/useDesktopWorkbench'
import { useDeviceTerminalWindows } from '../workbench/useDeviceTerminalWindows'
import WorkbenchCloseConfirmation from '../workbench/WorkbenchCloseConfirmation.vue'
import { createDesktopCapabilities } from './desktopCapabilities'
import { useDesktopAppState } from './useDesktopAppState'
import { useDesktopContextPanel } from './useDesktopContextPanel'
import { useDesktopExtensions } from './useDesktopExtensions'
import { useDesktopLifecycle } from './useDesktopLifecycle'
import { useDesktopNavigation } from './useDesktopNavigation'
import { useDesktopRecoveryNavigation } from './useDesktopRecoveryNavigation'
import { useDesktopSubmissionRecovery } from './useDesktopSubmissionRecovery'

const emit = defineEmits<{
  languageChange: [language: 'zh-CN' | 'en-US']
}>()
defineSlots<{ default: (props: { shell: DesktopShellBindings }) => unknown }>()
const desktopTheme = useDesktopTheme()
const api = requireDesktopApi()
const guestCatalog = new BrowserGuestCatalog(api.browser)
onScopeDispose(() => guestCatalog.dispose())
const router = useRouter()
const message = useMessage()
const showTaskError = useTaskErrorMessage()
const appState = useDesktopAppState({ api })
const { stores } = appState
onScopeDispose(api.browser.onDownloadsChanged((filename) => {
  if (filename)
    message.success(translateBuddy(stores.applicationSettings.language.value, 'desktop.context.browserDownloadFinished', { filename }))
}))
const cloudBackup = useCloudBackupFeedback({ api: api.sync, language: stores.applicationSettings.language, notify: (type, content) => message[type](content) })

useDesktopTypography(() => stores.applicationSettings.config.value?.desktop.typography)
useDesktopReadingWidth(() => stores.applicationSettings.config.value?.desktop.chat.readingWidth)
useProvideDesktopUpdates(stores.updates)
useProvideModelsContext(stores.modelProviders)
const runtimeReady = computed(() => stores.runtimeSupervisor.runtimeState.value.status === 'ready')
const buddyDirectory = useProvideBuddiesContext({ api: api.localChat.buddies, ready: runtimeReady })
const taskIndex = useTaskIndex({
  api: api.localChat,
  applicationSettings: stores.applicationSettings,
  ready: runtimeReady,
  onTaskRemoved,
  beforeTaskDelete,
  beforeTaskMove,
  onSpaceCreated,
})
const diagnostics = createRendererDiagnostics(api.app.logs)
taskIndex.data.onDidReceiveFirstGlobalPage(durationMs => diagnostics.events.publish({ event: 'workbench.history.first_page_received', level: 'info', durationMs }))
provide(rendererDiagnosticKey, diagnostics.events.publish)
const fileOpening = useProvideFileOpening(api.extensions)
const workbench = useDesktopWorkbench({
  beforeExtensionClose: prepareExtensionClose,
  fileOpening,
  buddyCatalog: buddyDirectory.catalog,
  api,
  events: diagnostics.events,
  stores,
  taskIndex,
  router,
  resources: getResources,
  onError: () => message.error(translateBuddy(stores.applicationSettings.language.value, 'desktop.command.failed')),
})

onScopeDispose(() => {
  void workbench.dispose().finally(() => diagnostics.dispose()).catch(() => {})
})
fileOpening.bindRegistry(workbench.controller.registry)
provide(desktopWorkbenchKey, workbench)
provide(fileOperationsKey, workbench.fileOperations)
provide(sessionReferenceNavigationKey, id => workbench.openTask(id, { direction: 'right' }))
provide(workbenchSelectionReferencesKey, workbench.selectionReferences)

const { extensions, extensionViews, settingsRegistry, pages, picker, chooseTarget, extensionWindow, extensionDocument } = useDesktopExtensions({
  workbench,
  router,
  settings: stores.applicationSettings,
  theme: desktopTheme,
  resources: getResources,
})
const resources = useDesktopContextPanel({
  workbench,
  index: taskIndex.index,
  config: stores.applicationSettings.config,
  currentPage: pages.current,
  runtimeReady,
  guestCatalog,
  extensionViews,
  fileOpening,
})

function prepareExtensionClose(id: string, signal?: AbortSignal) {
  return extensionViews.prepareClosePlan(id, signal)
}
function getResources() {
  return resources
}

const capabilities = createDesktopCapabilities({ api, stores, selectedModel: computed(() => workbench.activeTask.value?.workspace.composer.selectedModel.value ?? null), onAutomationRunFailure: error => message.error(error) })
function onSpaceCreated(id: string) {
  return workbench.newTask({ spaceId: id })
}
async function beforeTaskMove(id: string) {
  return await workbench.pool.peek({ scheme: 'task', id, data: {} })?.flushDrafts() ?? true
}
function beforeTaskDelete(id: string) {
  return workbench.prepareTaskDeletion(id)
}
function onTaskRemoved(id: string, source?: 'history' | 'archive') {
  return workbench.discardTask(id, { openDraftIfEmpty: source === 'history' })
}
watch(taskIndex.errorMessage, (error) => {
  if (error) {
    showTaskError(error)
    taskIndex.dismissError()
  }
})
watch(stores.modelProviders.modelProviderError, (error) => {
  if (!error)
    return
  showTaskError(error)
  stores.modelProviders.clearModelProviderError()
})
const shell = useDesktopShellState(stores.applicationSettings, api)
const lifecycle = useDesktopLifecycle({
  api,
  appState,
  automations: capabilities.automations,
  shell,
  taskIndex,
  prepareSurface: async () => {
    await router.isReady()
    void extensions.refresh()
    await workbench.initialize()
  },
  flushSurface: async () => {
    resources.flushTreeViews()
    await nextTick()
    return workbench.flush()
  },
  prepareQuit: extensionViews.prepareAllClose,
  refreshSurface: workbench.pool.refresh.bind(workbench.pool),
})
const shortcuts = useDesktopKeybindings(workbench.controller.registry, stores.applicationSettings, () => shell.appInfo.value?.platform ?? 'linux')
const { ready } = lifecycle
const { recoveryWorkspace, openRecoveryTask } = useDesktopRecoveryNavigation(router, ready, workbench)
useDesktopSubmissionRecovery({
  api: api.localChat,
  ready: computed(() => runtimeReady.value && !lifecycle.loading.value && !lifecycle.failed.value),
  workbench,
  adoptDraft: (draftId, conversationId) => resources.adoptDraft(draftId, conversationId),
  openTask: openRecoveryTask,
  refreshIndex: () => taskIndex.refresh(),
})
provide(runtimeAvailabilityKey, { loading: lifecycle.loading, maintenance: lifecycle.maintenance, failed: lifecycle.failed, language: stores.applicationSettings.language, retry: lifecycle.retry })
const navigation = useDesktopNavigation({
  router,
  ready,
  session: {
    activeTaskId: workbench.activeTaskId,
    spaceId: computed(() => workbench.focusedTask.value?.session.spaceId.value ?? null),
    navigationVersion: () => workbench.navigationVersion,
    openTask: workbench.revealTask,
    startTask: spaceId => workbench.newTask({ spaceId }),
  },
  activeBranchId: computed(() => workbench.focusedTask.value?.workspace.session.activeBranchId.value ?? null),
  activeViewId: workbench.activeViewId,
  notifications: stores.notifications,
  openUpdate: () => stores.updates.openDetails(false),
  getRun: api.localChat.runs.get,
  onSearchMiss: () => message.warning(translateBuddy(stores.applicationSettings.language.value, 'desktop.search.unavailable')),
  activateRunBranch: async (run, signal) => {
    const task = workbench.focusedTask.value
    if (task?.session.activeTaskId.value !== run.conversationId)
      return false
    return task.workspace.session.activeBranchId.value === run.branchId
      || await task.workspace.transcript.activateBranch(run.branchId, false, signal)
  },
  onError: () => message.error(translateBuddy(stores.applicationSettings.language.value, 'desktop.command.failed')),
})
useProvideBrowserDraftAttachmentHost(createBrowserDraftAttachmentHost({
  references: workbench.selectionReferences,
  controller: workbench.controller,
  pool: workbench.pool,
  taskIndex,
  router,
  chooseTarget,
  prepareNewTaskInput: workbench.prepareNewTaskInput,
  showTaskInput: workbench.showTaskInput,
  openTask: conversationId => navigation.openTask(conversationId),
}))
const { notificationTarget } = navigation
onScopeDispose(api.app.onOpenTarget(navigation.openTarget))
const browserGuestHost = useTemplateRef<DesktopBrowserGuestSurfaceHost>('browserGuestHost')
const browserGuests = useBrowserGuestHost(browserGuestHost)
onScopeDispose(workbench.controller.subscribe(() => void nextTick(() => browserGuests.layout?.())))
const toggleAppSidebar = () => void shell.setAppSidebarCollapsed(!shell.appSidebarCollapsed.value)

const onboarding = useDesktopOnboarding({
  settings: stores.applicationSettings,
  providers: stores.modelProviders,
  buddies: buddyDirectory,
  onComplete: () => navigation.navigate(desktopRouteLocations.tasks()),
})
const featureDiscovery = useFeatureDiscovery({
  settings: stores.applicationSettings,
  appInfo: shell.appInfo,
  visit: async (id) => {
    const location = {
      'navigation-layout': desktopRouteLocations.settings('appearance'),
      'npc-team': desktopRouteLocations.buddies(buddyDirectory.catalog.value?.defaultBuddyId),
      'additional-directories': desktopRouteLocations.tasks(),
      'network-permissions': desktopRouteLocations.settings('browser'),
      'follow-up-behavior': desktopRouteLocations.settings('runtime'),
      'codemode-concurrency': desktopRouteLocations.settings('runtime'),
      'speech-settings': desktopRouteLocations.settings('speech'),
      'image-settings': desktopRouteLocations.settings('models'),
      'task-archive': desktopRouteLocations.settings('task-archive'),
      'chinese-input-triggers': desktopRouteLocations.settings('general'),
      'mobile-connections': desktopRouteLocations.connections(),
    }[id]
    await navigation.navigate(location)
    if (router.currentRoute.value.path !== router.resolve(location).path)
      return false
    return id === 'additional-directories' ? taskIndex.index.sidebar.setLayout({ collapsed: false }) : true
  },
  onError: () => message.error(translateBuddy(stores.applicationSettings.language.value, 'desktop.command.failed')),
})
watch(() => router.currentRoute.value.fullPath, () => featureDiscovery.routeChanged())
const userProfile = computed(() => resolveUserProfile(
  stores.applicationSettings.config.value?.desktop.profile,
  shell.appInfo.value,
))
const shellBindings: DesktopShellBindings = {
  onboarding,
  featureDiscovery,
  navigationLayout: shell.navigationLayout,
  pages,
  shortcuts,
  contextPanelGlobal: computed(() => stores.applicationSettings.config.value?.desktop.contextPanelGlobal ?? false),
  workbench,
  resources,
  resourceContext: {
    getChangeOverview: api.localChat.changes.overview,
    files: api.localChat.spaces,
    getNodeDetail: api.localChat.conversations.getNodeDetail,
    getChangeSet: api.localChat.changes.get,
    readArtifactText: api.localChat.artifacts.readText,
    resolveTaskFile: api.localChat.taskFiles.resolve,
  },
  lifecycle,
  appInfo: shell.appInfo,
  navigation,
  notifications: stores.notifications,
  userProfile,
  taskIndex: taskIndex.index,
  toggleAppSidebar,
}

const deviceTerminals = useDeviceTerminalWindows({
  api: api.terminal,
  host: contentWindows,
  language: stores.applicationSettings.language,
  onError: reason => message.error(reason),
})
const connectionSpaceTarget = shallowRef<LinuxTarget | null>(null)

async function openConnectionTaskWindow(spaceId: string | null) {
  const result = await workbench.newTaskWindow(spaceId)
  if (result === 'windowFailed' || result === 'initializationFailed')
    message.error(translateBuddy(stores.applicationSettings.language.value, result === 'windowFailed' ? 'connections.taskWindowFailed' : 'connections.taskInitializationFailed'))
  return result === 'opened'
}

async function createConnectionSpaceForTask(input: TaskSpaceInput): Promise<boolean> {
  const space = await taskIndex.createSpace(input)
  if (!space)
    return false
  connectionSpaceTarget.value = null
  await openConnectionTaskWindow(space.id)
  return true
}

useProvideConnections({
  api: api.localChat.privateNetwork,
  ready: runtimeReady,
  hostName: computed(() => userProfile.value.deviceName),
  platform: computed(() => userProfile.value.platform),
  actions: {
    spaces: taskIndex.index.spaces,
    openTerminal: deviceTerminals.open,
    openTaskWindow: openConnectionTaskWindow,
    createSpaceForTask: target => connectionSpaceTarget.value = target,
    renderSpaceIcon: space => h(DesktopSpaceIcon, { icon: space.icon, iconColor: space.iconColor, size: 16 }),
  },
})
const mentionTabShortcuts = computed(() => resolveComposerMentionTabShortcuts(stores.applicationSettings.config.value?.desktop.keybindings))
const desktopUi = useProvideDesktopUi({
  appIconUrl: computed(() => shell.appInfo.value?.appIconUrl),
  isDark: desktopTheme.isDark,
  chat: computed(() => stores.applicationSettings.config.value?.desktop.chat ?? DEFAULT_DESKTOP_CHAT_PREFERENCES),
  platform: shortcuts.platform,
  mentionMultiSelectShortcut: computed(() => resolveComposerMentionShortcut(stores.applicationSettings.config.value?.desktop.keybindings)),
  mentionPreviousTabShortcut: computed(() => mentionTabShortcuts.value.previous),
  mentionNextTabShortcut: computed(() => mentionTabShortcuts.value.next),
  mentionBackShortcut: computed(() => resolveComposerMentionBackShortcut(stores.applicationSettings.config.value?.desktop.keybindings)),
  language: stores.applicationSettings.language,
  appSidebarCollapsed: shell.appSidebarCollapsed,
  userName: computed(() => userProfile.value.userName),
})
onScopeDispose(registerTaskProjectionRenderer(desktopUi, buddyDirectory.profiles, desktopTheme.overrides))
useProvideTaskEnvironment({
  resources,
  remoteProgramTarget: (view, owner) => remoteProgramTarget(extensions.installed.value, view, owner),
  browser: api.browser,
  preferredBrowserSource: computed(() => stores.applicationSettings.config.value?.browser.preferredSource ?? 'builtin'),
  browserGuests,
  clipboard: api.clipboard,
  notificationTarget,
  resultIntent: navigation.resultIntent,
  unseenAutomationRuns: computed(() => {
    const byTask = new Map<string, Set<string>>()
    for (const item of stores.notifications.items.value) {
      if (item.attention !== 'unseen' || (item.kind !== 'automation.run.completed' && item.kind !== 'automation.run.failed'))
        continue
      const { conversationId, runId } = item.action
      const ids = byTask.get(conversationId) ?? new Set<string>()
      ids.add(runId)
      byTask.set(conversationId, ids)
    }
    return byTask
  }),
})
useProvideSettingsContext({
  openOnboarding: onboarding.open,
  featureDiscovery: { open: featureDiscovery.open, unreadCount: computed(() => featureDiscovery.unread.value.length) },
  registry: settingsRegistry,
  pluginSettings: usePluginSettings(extensions.installed, extensions.api),
  shortcuts,
  browser: api.browser,
  applicationSettings: stores.applicationSettings,
  appInfo: shell.appInfo,
  dataSettings: capabilities.dataSettings,
  storageUsage: stores.storageUsage,
  storage: stores.storage,
  cloudBackup,
  ready,
  webSettings: capabilities.webSettings,
  mcpSettings: capabilities.mcpSettings,
  prompts: api.localChat.prompts,
  writeClipboardText: text => api.clipboard.writeText(text),
  taskArchive: taskIndex.index.archive,
  taskArchiveSpaces: taskIndex.index.spaces,
  openTask: navigation.openTask,
})
useProvideSkillsContext({
  startCreation: (spaceId, prompt) => workbench.startTaskWithSkill('skill-creator', prompt, spaceId),
  writeClipboardText: text => api.clipboard.writeText(text),
  api: api.localChat.skills,
  spaces: taskIndex.index.spaces,
  ready,
})
useProvideAutomationContext({
  onTaskDeleted: onTaskRemoved,
  beforeTaskDelete,
  automations: capabilities.automations,
  openTask: navigation.openTask,
  ready,
  refreshTasks: async () => {
    await taskIndex.index.refresh()
  },
  spaces: taskIndex.index.spaces,
})

watch(() => stores.applicationSettings.config.value?.desktop.language, (language) => {
  if (language)
    emit('languageChange', resolveBuddyLocale(language))
}, { immediate: true })
</script>

<template>
  <WorkbenchCloseConfirmation v-for="[key, prompt] in closeConfirmations" :key="key" :prompt="prompt" />
  <DesktopTerminalWindows :windows="deviceTerminals" :api="api.terminal" :language="stores.applicationSettings.language.value" />
  <DesktopSpaceDialog
    v-if="connectionSpaceTarget"
    :show="true"
    :space="null"
    :initial-target="connectionSpaceTarget"
    :language="stores.applicationSettings.language.value"
    :select-directory="taskIndex.index.selectSpaceDirectory"
    :save="createConnectionSpaceForTask"
    @update:show="show => { if (!show) connectionSpaceTarget = null }"
  />
  <ContentWindowModal v-if="picker" :overlay="extensionWindow(picker.viewId)?.overlay" show preset="dialog" :show-icon="false" :title="translateBuddy(stores.applicationSettings.language.value, 'desktop.chat.quoteChooseTarget')" style="width: min(420px, calc(100vw - 32px))" @close="picker.finish(null)" @mask-click="picker.finish(null)" @esc="picker.finish(null)">
    <ReferenceTargetPicker :language="stores.applicationSettings.language.value" :title="picker.title" :targets="picker.targets" :allow-clipboard="picker.allowClipboard" @choose="picker.finish" />
  </ContentWindowModal>
  <WorkbenchSurfaceHost v-slot="{ layout }">
    <DesktopBrowserGuestHost ref="browserGuestHost" :api="api.browser" :catalog="guestCatalog" :layout="layout" />
    <DesktopExtensionFrameHost :layout="layout" :resolve-document="extensionDocument" />
  </WorkbenchSurfaceHost>
  <DesktopExtensionOverlays />
  <DesktopExtensionReviewHost />
  <DesktopSkillReviewHost />
  <DesktopRecoveryHost
    :language="stores.applicationSettings.language.value" :register-action="navigation.registerNotificationAction" :notifications="stores.notifications.items.value"
    :workspace="recoveryWorkspace" :open-task="openRecoveryTask" :open-draft="workbench.openRecoveredDraft"
  />
  <DesktopUpdateHost v-if="!onboarding.pending.value" :language="stores.applicationSettings.language.value" />
  <slot :shell="shellBindings" />
</template>
