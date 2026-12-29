<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { ScreenshotDestination } from '@buddy-shared/browser/browserPreferences'
import type { TaskBrowserContextTab } from '../../model/context-panel/taskContextPanel'
import type { BrowserToolbarBusyAction, BrowserToolbarMenuActionKey } from './browserToolbarMenu'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { useTimeoutFn } from '@vueuse/core'
import { NButton, useMessage } from 'naive-ui'
import { computed, nextTick, shallowRef, toRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { useBrowserDraftAttachmentHost } from '@/shared/ui/selection/browserDraftAttachmentContext'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { useSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import WorkbenchPanelContent from '@/workbench/browser/WorkbenchPanelContent.vue'
import { browserTaskId } from '../../model/context-panel/browserTabRestore'
import DesktopBrowserControlBar from './DesktopBrowserControlBar.vue'
import DesktopBrowserErrorPage from './DesktopBrowserErrorPage.vue'
import DesktopBrowserFindBar from './DesktopBrowserFindBar.vue'
import DesktopBrowserLoadingBar from './DesktopBrowserLoadingBar.vue'
import DesktopBrowserPasswordRequest from './DesktopBrowserPasswordRequest.vue'
import DesktopBrowserPresentationAnchor from './DesktopBrowserPresentationAnchor.vue'
import DesktopBrowserToolbar from './DesktopBrowserToolbar.vue'
import { useBrowserAddress } from './useBrowserAddress'
import { useBrowserContextSurface } from './useBrowserContextSurface'
import { browserElementPickMenuPosition, useBrowserElementReference } from './useBrowserElementReference'
import { browserPasswordTitle, useBrowserPasswordPanels } from './useBrowserPasswordPanels'

const props = defineProps<{
  tab: TaskBrowserContextTab | null
  api: DesktopBrowserApi
  guestHost: DesktopBrowserGuestSurfaceHost
  state: DesktopBrowserState | null
  updateState: (state: DesktopBrowserState) => void
  sessionReady: (state: DesktopBrowserState, key?: string) => void
  language: BuddyLocale
  visible: boolean
  canMoveTab?: boolean
  openLocalFile: (sessionId: string, path: string) => Promise<boolean>
}>()
const emit = defineEmits<{ presented: [tabId: string | null], detachTab: [], manageTabs: [], newIncognitoTab: [currentUrl?: boolean] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const browserTab = toRef(() => props.tab)
const surfaceElement = useTemplateRef<HTMLElement>('surfaceElement')
const presentations = computed(() => props.guestHost.presentations)
const location = computed(() => props.state ? presentations.value?.location(props.state.sessionId) ?? 'loading' : 'main')
const moving = computed(() => Boolean(props.state && presentations.value?.isMoving(props.state.sessionId)))
const mainVisible = computed(() => props.visible && location.value === 'main')
const interactive = computed(() => mainVisible.value && !moving.value)
const browserView = useBrowserContextSurface({
  api: props.api,
  conversationId: computed(() => browserTab.value?.conversationId ?? null),
  tabId: computed(() => browserTab.value?.browserKey),
  enabled: computed(() => Boolean(browserTab.value && props.visible)),
  visible: mainVisible,
  state: toRef(() => props.state),
  updateState: state => props.updateState(state),
  sessionReady: (state, key) => props.sessionReady(state, key),
  guestHost: props.guestHost,
  surfaceElement,
})
async function openHtml(sessionId: string, path: string) {
  try {
    return await props.openLocalFile(sessionId, path)
  }
  catch {
    if (props.visible && props.state?.sessionId === sessionId)
      message.error(t('desktop.context.browserHtmlFailed'))
    return false
  }
}
const { address, openAddress, updateAddress } = useBrowserAddress(browserView.state, browserView.navigate, {
  open: openHtml,
  invalid: () => message.warning(t('desktop.context.browserAddressInvalid')),
})
const browserState = browserView.state
const draftAttachmentHost = useBrowserDraftAttachmentHost()
const browserViewId = computed(() => `browser:${browserTab.value?.id ?? ''}`)
const downloadSession = computed(() => interactive.value && browserState.value
  ? {
      api: props.api,
      sessionId: browserState.value.sessionId,
      profileMode: browserState.value.profileMode,
      sourceViewId: browserViewId.value,
    }
  : undefined)
const browserFailed = computed(() => browserView.failed.value || browserState.value?.status === 'error' || browserState.value?.certificate?.status === 'pending')
async function decideCertificate(action: 'trust' | 'reject') {
  const state = browserState.value
  if (!interactive.value || state?.certificate?.status !== 'pending')
    return
  const { sessionId, pageId, certificate } = state
  if (!await props.api.respondToCertificate({ sessionId, pageId, id: certificate.id, action }).catch(() => false))
    message.warning(t('desktop.context.browserCertificateChanged'))
}
const canDetach = computed(() => Boolean(props.canMoveTab && interactive.value && browserView.presented.value))
const displayReady = computed(() => location.value === 'window' || location.value === 'error' || browserView.presented.value || browserFailed.value)
watch(() => displayReady.value ? browserTab.value?.id ?? null : null, id => emit('presented', id), { immediate: true, flush: 'sync' })
const tabLimitVisible = shallowRef(false)
const noticeLabels = {
  'popup-blocked': 'desktop.context.browserPopupBlocked',
  'download-blocked': 'desktop.context.browserDownloadBlocked',
  'tab-limit': 'desktop.context.browserTabLimit',
  'unsupported-link': 'desktop.context.browserUnsupportedLink',
} satisfies Record<NonNullable<DesktopBrowserState['notice']>['kind'], BuddyI18nKey>
watch(() => interactive.value && displayReady.value ? browserState.value?.notice?.id : undefined, (id, _, onCleanup) => {
  const kind = id && browserView.consumeNotice()
  if (!kind)
    return
  if (kind === 'tab-limit') {
    tabLimitVisible.value = true
    onCleanup(() => tabLimitVisible.value = false)
    return
  }
  const warning = message.warning(t(noticeLabels[kind]))
  onCleanup(() => warning.destroy())
}, { immediate: true })
watch(() => interactive.value && browserState.value?.status === 'ready' && browserState.value.error?.code === 'BROWSER_PERMISSION_DENIED'
  ? browserState.value.sessionId
  : null, (sessionId, _, onCleanup) => {
  if (!sessionId)
    return
  const warning = message.warning(t('desktop.context.browserPermissionDenied'))
  onCleanup(() => warning.destroy())
}, { immediate: true })
const selectionReferences = useSelectionReferences()
const pickerOwner = computed(() => JSON.stringify([browserTab.value?.scope, browserState.value?.sessionId, browserState.value?.pageId, browserState.value?.documentVersion, browserState.value?.url]))
const selection = useResourceSelectionQuote({
  viewId: () => browserViewId.value,
  ownerKey: () => pickerOwner.value,
  visible: () => interactive.value,
  language: () => props.language,
})
const picker = useBrowserElementReference({
  api: props.api,
  state: browserState,
  viewId: browserViewId,
  visible: interactive,
  feedback(result, title) {
    if (result === 'added')
      message.success(t('desktop.chat.quoteAddedToTarget', { title: title ?? '' }))
    else if (result === 'duplicate')
      message.info(t('desktop.chat.quoteDuplicate'))
    else if (result === 'limit')
      message.warning(t('desktop.chat.quoteLimit'))
    else if (result === 'no-target')
      message.warning(t('desktop.chat.quoteNoTarget'))
    else if (result === 'target-changed')
      message.warning(t('desktop.chat.quoteTargetChanged'))
    else
      message.warning(t('desktop.context.browserPickUnavailable'))
  },
  choose(request, anchor) {
    const rect = surfaceElement.value?.getBoundingClientRect()
    if (!rect?.width || !rect.height) {
      message.warning(t('desktop.chat.quoteTargetChanged'))
      return
    }
    const position = browserElementPickMenuPosition(anchor, rect)
    selection.openRequest(request, position.x, position.y)
  },
})
watch(() => selectionReferences?.captureScope(browserViewId.value)?.sourceIdentity, () => picker.cancel(), { flush: 'sync' })
const browserBlank = computed(() => browserState.value?.url === 'about:blank' && browserState.value.status === 'idle' && !browserView.isLoading.value)
const controlState = computed(() => {
  const state = browserState.value
  if (!state || state.profileMode === 'incognito')
    return null
  return state.workState ?? (state.controller === 'agent' ? 'working' : null)
})
const controlCollapsed = shallowRef(false)
const controlBar = useTemplateRef<InstanceType<typeof DesktopBrowserControlBar>>('controlBar')
const controlEntry = useTemplateRef<HTMLButtonElement>('controlEntry')
const controlAllowed = shallowRef(false)
const dismissAllowed = useTimeoutFn(() => controlAllowed.value = false, 1500, { immediate: false })
watch([interactive, controlState, () => browserState.value?.sessionId, () => browserState.value?.pageId], () => {
  dismissAllowed.stop()
  controlAllowed.value = false
})
const passwordRequest = computed(() => interactive.value && controlState.value === 'working' && !browserView.isTakingControl.value
  ? browserState.value?.passwordRequest
  : undefined)
const passwordPanels = useBrowserPasswordPanels()
watch(() => passwordRequest.value?.id, (id, _, onCleanup) => {
  if (id) {
    passwordPanels.add(id)
    onCleanup(() => passwordPanels.delete(id))
  }
}, { immediate: true })
const controlMode = computed(() => {
  if (passwordRequest.value)
    return 'password'
  return controlState.value ?? (controlAllowed.value ? 'allowed' : null)
})
const compact = computed(() => controlCollapsed.value && !!controlState.value && !passwordRequest.value && !browserView.isTakingControl.value)
const controlLabel = computed(() => {
  switch (controlMode.value) {
    case 'working': return t('desktop.context.browserAgentControlling')
    case 'user_controlled': return t('desktop.context.browserManualMode')
    case 'password': return t(browserPasswordTitle(passwordRequest.value?.mode))
    case 'allowed': return t('desktop.context.browserControlAllowed')
    default: return ''
  }
})
const expandLabel = computed(() => t('desktop.context.browserExpandControl', { status: controlLabel.value }))
const pendingControl = computed(() => browserView.isTakingControl.value
  ? t(controlState.value === 'user_controlled' ? 'desktop.context.browserReturningControl' : 'desktop.context.browserTakingControl')
  : '')

async function setControlCollapsed(collapsed: boolean) {
  controlCollapsed.value = collapsed
  await nextTick()
  if (collapsed)
    controlEntry.value?.focus({ preventScroll: true })
  else
    controlBar.value?.focus()
}

async function changeControl() {
  const before = browserState.value
  const bar = controlBar.value
  if (!bar || !before || !interactive.value || browserView.isTakingControl.value)
    return
  const manual = controlState.value === 'user_controlled'
  const success = await browserView.takeControl()
  await nextTick()
  const current = browserState.value
  if (!interactive.value || !current || current.sessionId !== before.sessionId || current.pageId !== before.pageId)
    return
  if (!success) {
    if (bar === controlBar.value && current.controlEpoch === before.controlEpoch)
      message.error(t(manual ? 'desktop.context.browserReturnControlFailed' : 'desktop.context.browserTakeControlFailed'))
    return
  }
  if (manual && !controlState.value) {
    controlAllowed.value = true
    dismissAllowed.start()
  }
}

const busyAction = computed<BrowserToolbarBusyAction | null>(() => {
  if (browserView.isCapturingScreenshot.value)
    return 'screenshot'
  if (browserView.isOpeningExternal.value)
    return 'external'
  if (browserView.isShowingFileInFolder.value)
    return 'folder'
  return browserView.isSettingZoom.value ? 'zoom' : null
})
async function captureScreenshot(destination: ScreenshotDestination | 'draft') {
  if (!interactive.value)
    return
  if (destination === 'draft') {
    const snapshot = browserState.value
    if (!snapshot || !draftAttachmentHost) {
      message.error(t('desktop.browser.screenshotFailed'))
      return
    }
    const { sessionId, pageId, documentVersion } = snapshot
    const valid = () => interactive.value && browserState.value?.sessionId === sessionId && browserState.value?.pageId === pageId && browserState.value.documentVersion === documentVersion
    const captured = await browserView.captureScreenshotImage()
    if (!captured) {
      message.error(t('desktop.browser.screenshotFailed'))
      return
    }
    if (!valid()) {
      message.warning(t('desktop.chat.quoteTargetChanged'))
      return
    }
    const file = new File([Uint8Array.from(captured.bytes)], captured.name, { type: captured.mimeType })
    const outcome = await draftAttachmentHost.importFileToDraft({
      sourceViewId: browserViewId.value,
      title: captured.name,
      preferredConversationId: snapshot.profileMode === 'incognito' || !browserTab.value ? null : browserTaskId(browserTab.value),
      allowDirectTarget: snapshot.profileMode !== 'incognito',
      isSourceValid: valid,
      readFile: async () => file,
    })
    if (outcome.status === 'added')
      message.success(t(outcome.isNewTask ? 'desktop.browser.screenshotAddedToNewTask' : 'desktop.browser.screenshotAddedToDraft', { title: outcome.targetTitle }))
    else if (outcome.status === 'source-changed')
      message.warning(t('desktop.chat.quoteTargetChanged'))
    else if (outcome.status === 'unavailable')
      message.warning(t('desktop.chat.quoteNoTarget'))
    else if (outcome.status === 'import-failed')
      message.error(t('desktop.browser.screenshotFailed'))
    return
  }
  const result = await browserView.captureScreenshot(destination)
  if (result === 'saved' || result === 'copied')
    message.success(t(result === 'saved' ? 'desktop.browser.screenshotSaved' : 'desktop.browser.screenshotCopied'))
  else if (result === 'failed')
    message.error(t('desktop.browser.screenshotFailed'))
}
async function setZoom(factor: number | null) {
  if (!await browserView.setZoomFactor(factor))
    message.error(t('desktop.browser.zoomFailed'))
}
const browserToolbar = useTemplateRef<InstanceType<typeof DesktopBrowserToolbar>>('browserToolbar')
const findBar = useTemplateRef<InstanceType<typeof DesktopBrowserFindBar>>('findBar')
async function setDevToolsOpen(open: boolean) {
  const pageId = browserState.value?.pageId
  if (!await browserView.setDevToolsOpen(open) && interactive.value && browserState.value?.pageId === pageId)
    message.error(t('desktop.context.browserDevToolsFailed'))
}
async function focusWindow() {
  const state = browserState.value
  if (!props.visible || !state?.pageId)
    return
  try {
    await presentations.value?.move({ sessionId: state.sessionId, pageId: state.pageId, destination: 'focus' })
  }
  catch {
    if (props.visible && browserState.value?.sessionId === state.sessionId)
      message.error(t('desktop.context.browserWindowActionFailed'))
  }
}
function browserMenu(action: BrowserToolbarMenuActionKey) {
  if (!interactive.value)
    return
  if (action === 'move-to-window' && canDetach.value && !busyAction.value)
    emit('detachTab')
  else if (action === 'find-in-page')
    void findBar.value?.show()
  else if (action === 'open-devtools' || action === 'close-devtools')
    void setDevToolsOpen(action === 'open-devtools')
  else if (action === 'new-incognito-tab')
    emit('newIncognitoTab')
  else if (action === 'open-private-url')
    emit('newIncognitoTab', true)
  else if (action === 'open-external')
    void browserView.openExternal()
  else if (action === 'show-file-in-folder')
    void browserView.showFileInFolder()
}
</script>

<template>
  <DesktopBrowserPresentationAnchor
    v-if="browserTab && location !== 'main'" :location="location" :language="language" :busy="moving || !browserState?.pageId"
    :label="browserState?.title.trim() || browserState?.url || ''"
    @focus-window="focusWindow" @retry="presentations?.refresh()"
  />
  <WorkbenchPanelContent v-else-if="browserTab">
    <template #toolbar>
      <div v-if="displayReady" class="relative min-w-0 flex-1 [container-type:inline-size]" :inert="moving">
        <DesktopBrowserToolbar
          ref="browserToolbar" :can-detach="canDetach"
          :picking="picker.picking.value" :pick-label="t('desktop.context.browserPickElement')" :pick-disabled="!selectionReferences || browserState?.status !== 'ready' || controlState === 'working' || browserView.isTakingControl.value || busyAction !== null"
          :address="address"
          :busy-action="busyAction" :language="language" :state="browserState" :downloads="downloadSession" @keydown="findBar?.keydown($event)"
          @back="browserView.goBack" @forward="browserView.goForward" @navigate="openAddress" @reload="browserView.reload"
          @stop="browserView.stop" @update:address="updateAddress" @menu="browserMenu" @screenshot="captureScreenshot" @zoom="setZoom" @pick="picker.toggle"
        >
          <template v-if="compact" #control>
            <ContentWindowTooltip placement="top">
              <template #trigger>
                <button
                  ref="controlEntry" type="button" class="desktop-browser-control-entry flex h-[1.875rem] flex-none items-center gap-1.5 rounded-icon border-0 px-2 cursor-pointer text-[12px] font-500 whitespace-nowrap hover:bg-hover ui-focus-ring"
                  :class="controlState === 'working' ? 'bg-accent-subtle text-accent-on-surface' : 'bg-subtle text-fg'"
                  data-testid="browser-expand-control" aria-expanded="false" :aria-label="expandLabel" @click="setControlCollapsed(false)"
                >
                  <span class="w-1.5 h-1.5 rounded-full" :class="controlState === 'working' ? 'bg-accent' : 'bg-muted'" aria-hidden="true" />
                  {{ controlState === 'working' ? 'Lexora' : controlLabel }}
                </button>
              </template>
              <span role="tooltip">{{ expandLabel }}</span>
            </ContentWindowTooltip>
          </template>
        </DesktopBrowserToolbar>
        <DesktopBrowserLoadingBar :key="browserTab.id" :loading="browserView.isLoading.value" :failed="browserFailed" :language="language" />
      </div>
    </template>
    <ResourceSelectionQuoteMenu :selection="selection" :language="language" />
    <section class="desktop-browser-context-surface relative flex min-w-0 min-h-0 flex-1 flex-col bg-surface" data-testid="browser-context-surface">
      <DesktopBrowserFindBar
        v-if="interactive && browserState && !picker.picking.value && !passwordRequest" :key="`${browserState.sessionId}:${browserState.pageId}:${browserState.documentVersion ?? 0}`"
        ref="findBar" :api="api" :state="browserState" :language="language" @address="browserToolbar?.focusAddress()" @reload="browserView.reload"
      />
      <DesktopBrowserControlBar
        v-if="controlMode && !compact" ref="controlBar" :mode="controlMode" :label="controlLabel" :language="language"
        :pending="pendingControl" :inert="!interactive" @collapse="setControlCollapsed(true)" @change="changeControl"
      >
        <DesktopBrowserPasswordRequest
          v-if="browserState && passwordRequest"
          :key="JSON.stringify([browserState.sessionId, passwordRequest.id, passwordRequest.origin])"
          :api="api" :session-id="browserState.sessionId" :private-mode="browserState.profileMode === 'incognito'" :request="passwordRequest" :language="language"
          :certificate="browserState.certificate?.info"
        />
      </DesktopBrowserControlBar>
      <div v-if="tabLimitVisible" role="status" class="flex flex-wrap items-center gap-2 bg-subtle px-3 py-2 text-[13px] text-fg">
        <span class="min-w-0 flex-[1_1_12rem]">{{ t('desktop.context.browserTabLimit') }}</span>
        <NButton size="small" type="primary" secondary data-testid="browser-limit-manage-tabs" @click="tabLimitVisible = false; emit('manageTabs')">
          {{ t('desktop.context.manageBrowserTabs') }}
        </NButton>
        <NButton size="small" quaternary @click="tabLimitVisible = false">
          {{ t('common.close') }}
        </NButton>
      </div>
      <span
        class="desktop-browser-context-surface__announcement absolute w-[1px] h-[1px] overflow-hidden whitespace-nowrap"
        data-testid="browser-control-announcement"
        aria-atomic="true"
        aria-live="polite"
        role="status"
      >
        {{ passwordRequest ? `${controlLabel} · ${passwordRequest.origin}` : pendingControl || controlLabel }}
      </span>
      <div
        class="relative min-w-0 min-h-0 flex-1 bg-surface"
        data-testid="browser-guest-surface"
        role="group"
        :aria-label="t('desktop.context.browserViewport')"
        :aria-busy="!displayReady || browserView.isLoading.value"
      >
        <DesktopBrowserErrorPage v-if="browserFailed" :state="browserState" :initialization-failed="browserView.failed.value" :tab-limit-reached="browserView.tabLimitReached.value" :language="language" @retry="browserView.retry" @manage-tabs="emit('manageTabs')" @certificate="decideCertificate" />
        <div v-else ref="surfaceElement" class="absolute inset-0" />
        <div v-if="browserBlank && !browserFailed" class="desktop-browser-context-surface__empty absolute z-2 inset-0 grid place-items-center bg-surface text-muted p-[24px] pointer-events-none text-[13px] text-center">
          <button v-if="browserState && browserTab.restore?.kind === 'selection'" type="button" class="pointer-events-auto cursor-pointer border-0 bg-transparent text-accent-text ui-focus-ring" @click="openHtml(browserState.sessionId, browserTab.restore.path)">
            {{ t('desktop.context.browserSelectHtml', { path: browserTab.restore.path }) }}
          </button>
          <p v-else>
            {{ t('desktop.context.browserStartBrowsing') }}
          </p>
        </div>
      </div>
    </section>
  </WorkbenchPanelContent>
</template>

<style scoped lang="scss">
@container (max-width: 23rem) {
  .desktop-browser-control-entry {
    height: 1.75rem;
    padding-inline: 0.375rem;
    font-size: 0.71875rem;
  }
}

@container (max-width: 21.5rem) {
  .desktop-browser-control-entry span {
    display: none;
  }
}

.desktop-browser-context-surface__announcement {
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
}

.desktop-browser-context-surface__empty p {
  margin: 0;
}
</style>
