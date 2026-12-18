<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { TaskBrowserContextTab } from '../../model/context-panel/taskContextPanel'
import type { BrowserToolbarBusyAction, BrowserToolbarMenuActionKey } from './browserToolbarMenu'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { Pause16Regular, Play16Regular } from '@vicons/fluent'
import { useMessage } from 'naive-ui'
import { computed, shallowRef, toRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { useSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import WorkbenchPanelContent from '@/workbench/browser/WorkbenchPanelContent.vue'
import DesktopBrowserDownloads from './DesktopBrowserDownloads.vue'
import DesktopBrowserErrorPage from './DesktopBrowserErrorPage.vue'
import DesktopBrowserLoadingBar from './DesktopBrowserLoadingBar.vue'
import DesktopBrowserPasswordRequest from './DesktopBrowserPasswordRequest.vue'
import DesktopBrowserPresentationAnchor from './DesktopBrowserPresentationAnchor.vue'
import DesktopBrowserToolbar from './DesktopBrowserToolbar.vue'
import { useBrowserAddress } from './useBrowserAddress'
import { useBrowserContextSurface } from './useBrowserContextSurface'
import { browserElementPickMenuPosition, useBrowserElementReference } from './useBrowserElementReference'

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
const emit = defineEmits<{ presented: [tabId: string | null], detachTab: [] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const browserTab = toRef(() => props.tab)
const controlBar = useTemplateRef<HTMLElement>('controlBar')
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
  controlBar,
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
const browserFailed = computed(() => browserView.failed.value || browserState.value?.status === 'error')
const canDetach = computed(() => Boolean(props.canMoveTab && interactive.value && browserView.presented.value))
const displayReady = computed(() => location.value === 'window' || location.value === 'error' || browserView.presented.value || browserFailed.value)
watch(() => displayReady.value ? browserTab.value?.id ?? null : null, id => emit('presented', id), { immediate: true, flush: 'sync' })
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
  const warning = message.warning(t(noticeLabels[kind]))
  onCleanup(() => warning.destroy())
}, { immediate: true })
const selectionReferences = useSelectionReferences()
const browserViewId = computed(() => `browser:${browserTab.value?.id ?? ''}`)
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
const controlAnnouncement = shallowRef('')
const controlState = computed(() => {
  const state = browserState.value
  if (!state || state.profileMode === 'incognito')
    return null
  return state.workState ?? (state.controller === 'agent' ? 'working' : null)
})
const paused = computed(() => controlState.value === 'user_controlled')
const passwordRequest = computed(() => interactive.value && controlState.value === 'working' && !browserView.isTakingControl.value
  ? browserState.value?.passwordRequest
  : undefined)
const controlLabel = computed(() => paused.value ? t('desktop.context.browserReturnControl') : browserView.isTakingControl.value ? t('desktop.context.browserTakingControl') : t('desktop.context.browserTakeControl'))
watch(controlState, (state, previous) => {
  if (state === 'working')
    controlAnnouncement.value = t('desktop.context.browserAgentControlling')
  else if (state === 'user_controlled' || (previous === 'working' && !browserState.value?.owner?.turn))
    controlAnnouncement.value = t('desktop.context.browserAgentPaused')
  else
    controlAnnouncement.value = ''
})
const busyAction = computed<BrowserToolbarBusyAction | null>(() => {
  if (browserView.isSwitchingProfile.value)
    return 'profile'
  if (browserView.isCapturingScreenshot.value)
    return 'screenshot'
  if (browserView.isOpeningExternal.value)
    return 'external'
  if (browserView.isShowingFileInFolder.value)
    return 'folder'
  return browserView.isSettingZoom.value ? 'zoom' : null
})
async function captureScreenshot() {
  const result = await browserView.captureScreenshot()
  if (result === 'saved' || result === 'copied')
    message.success(t(result === 'saved' ? 'desktop.browser.screenshotSaved' : 'desktop.browser.screenshotCopied'))
  else if (result === 'failed')
    message.error(t('desktop.browser.screenshotFailed'))
}
async function setZoom(factor: number | null) {
  if (!await browserView.setZoomFactor(factor))
    message.error(t('desktop.browser.zoomFailed'))
}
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
  else if (action === 'capture-screenshot')
    void captureScreenshot()
  else if (action === 'open-devtools' || action === 'close-devtools')
    void setDevToolsOpen(action === 'open-devtools')
  else if (action === 'enter-incognito')
    void browserView.setProfileMode('incognito')
  else if (action === 'exit-incognito')
    void browserView.setProfileMode('default')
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
          :can-detach="canDetach" :picking="picker.picking.value" :pick-label="t('desktop.context.browserPickElement')"
          :pick-disabled="!selectionReferences || browserState?.status !== 'ready' || controlState === 'working' || busyAction !== null"
          :address="address" :busy-action="busyAction" :language="language" :state="browserState"
          @back="browserView.goBack" @forward="browserView.goForward" @navigate="openAddress" @reload="browserView.reload"
          @stop="browserView.stop" @update:address="updateAddress" @menu="browserMenu" @zoom="setZoom" @pick="picker.toggle"
        >
          <template #downloads>
            <DesktopBrowserDownloads v-if="interactive && browserState" :key="browserState.sessionId" :api="api" :session-id="browserState.sessionId" :language="language" />
          </template>
        </DesktopBrowserToolbar>
        <DesktopBrowserLoadingBar :key="browserTab.id" :loading="browserView.isLoading.value" :failed="browserFailed" :language="language" />
      </div>
    </template>
    <ResourceSelectionQuoteMenu :selection="selection" :language="language" />
    <section class="desktop-browser-context-surface relative flex min-w-0 min-h-0 flex-1 flex-col bg-surface" data-testid="browser-context-surface">
      <div
        v-if="controlState"
        ref="controlBar"
        class="absolute inset-x-0 top-0 z-2 flex min-w-0 min-h-[2.375rem] flex-none items-center justify-between gap-x-3 gap-y-1 border-b-1 border-b-solid border-b-accent-border bg-accent-subtle text-accent-on-surface pt-1 pr-2 pb-1 pl-3"
        :class="{ 'flex-wrap max-h-full overflow-y-auto': passwordRequest }"
        data-testid="browser-agent-control"
      >
        <span class="flex min-w-0 items-center gap-2 text-[0.75rem] font-600 whitespace-nowrap">
          <span class="w-2 h-2 flex-none rounded-full bg-accent" aria-hidden="true" />
          {{ paused ? t('desktop.context.browserAgentPaused') : t('desktop.context.browserAgentControlling') }}
        </span>
        <button
          class="desktop-browser-context-surface__take-control flex min-h-[1.875rem] flex-none items-center gap-[0.375rem] border-0 rounded-[0.375rem] bg-accent text-on-accent cursor-pointer text-[0.75rem] font-600 py-1 px-[0.625rem] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]"
          :data-testid="paused ? 'browser-return-control' : 'browser-take-control'"
          type="button"
          :aria-label="controlLabel"
          :aria-busy="browserView.isTakingControl.value"
          :disabled="browserView.isTakingControl.value"
          @click="browserView.takeControl"
        >
          <DesktopIcon aria-hidden="true" :component="paused ? Play16Regular : Pause16Regular" />
          <span>
            {{ controlLabel }}
          </span>
        </button>
        <DesktopBrowserPasswordRequest
          v-if="browserState && passwordRequest"
          :key="JSON.stringify([browserState.sessionId, passwordRequest.id, passwordRequest.origin])"
          :api="api" :session-id="browserState.sessionId" :request="passwordRequest" :language="language"
        />
      </div>
      <span
        class="desktop-browser-context-surface__announcement absolute w-[1px] h-[1px] overflow-hidden whitespace-nowrap"
        data-testid="browser-control-announcement"
        aria-atomic="true"
        aria-live="polite"
        role="status"
      >
        {{ passwordRequest ? `${t('desktop.context.browserPasswordFor')} ${passwordRequest.origin}` : controlAnnouncement }}
      </span>
      <div
        class="relative min-w-0 min-h-0 flex-1 bg-surface"
        data-testid="browser-guest-surface"
        role="group"
        :aria-label="t('desktop.context.browserViewport')"
        :aria-busy="!displayReady || browserView.isLoading.value"
      >
        <DesktopBrowserErrorPage v-if="browserFailed" :state="browserState" :initialization-failed="browserView.failed.value" :language="language" @retry="browserView.retry" />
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
.desktop-browser-context-surface__take-control:not(:disabled):hover {
  background: var(--buddy-accent-solid-hover);
}

.desktop-browser-context-surface__take-control:not(:disabled):active {
  background: var(--buddy-accent-solid-pressed);
}

.desktop-browser-context-surface__take-control:disabled {
  cursor: wait;
  opacity: 0.72;
}

.desktop-browser-context-surface__announcement {
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
}

.desktop-browser-context-surface__empty p {
  margin: 0;
}
</style>
