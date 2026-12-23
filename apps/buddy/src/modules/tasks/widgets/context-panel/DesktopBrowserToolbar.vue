<script setup lang="ts">
import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { ScreenshotDestination } from '@buddy-shared/browser/browserPreferences'
import type { DropdownOption, TooltipInst } from 'naive-ui'

import type { Component } from 'vue'
import type {
  BrowserDownloadSession,
  BrowserToolbarBusyAction,
  BrowserToolbarMenuActionKey,
} from './browserToolbarMenu'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopIconName } from '@/shared/ui/icon/desktopIcons'
import {
  ArrowClockwise16Regular,
  ArrowLeft16Regular,
  ArrowRight16Regular,
  Camera20Regular,
  FolderOpen20Regular,
  Globe16Regular,
  LockClosed16Regular,
  Open20Regular,
  Search20Regular,
  Stop16Regular,
  TabInPrivate20Regular,
  Warning16Regular,
} from '@vicons/fluent'
import { computed, h, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon } from '@/shared/ui/icon/windowTransferIcons'
import { getBrowserToolbarMenuActions } from './browserToolbarMenu'
import DesktopBrowserSiteInfo from './DesktopBrowserSiteInfo.vue'
import DesktopBrowserToolbarMenu from './DesktopBrowserToolbarMenu.vue'
import DesktopBrowserZoomControls from './DesktopBrowserZoomControls.vue'

const props = defineProps<{
  canDetach: boolean
  downloads?: BrowserDownloadSession
  picking?: boolean
  pickLabel?: string
  pickDisabled?: boolean
  busyAction: BrowserToolbarBusyAction | null
  language: BuddyLocale
  state: DesktopBrowserState | null
}>()
const emit = defineEmits<{
  pick: []
  back: []
  forward: []
  menu: [action: BrowserToolbarMenuActionKey]
  screenshot: [destination: ScreenshotDestination | 'draft']
  navigate: []
  reload: []
  stop: []
  zoom: [factor: number | null]
}>()
defineSlots<{ control?: () => unknown }>()
const address = defineModel<string>('address', { required: true })
const addressId = useId()
const addressInput = useTemplateRef<HTMLInputElement>('addressInput')
defineExpose({
  focusAddress() {
    addressInput.value?.focus({ preventScroll: true })
    addressInput.value?.select()
  },
})
const pickTooltip = useTemplateRef<TooltipInst>('pickTooltip')
const { t } = useBuddyI18n(() => props.language)

const securityKind = computed(() => props.state?.pendingUrl && props.state.certificate?.status !== 'pending' ? 'pending' : props.state?.security.kind ?? 'blank')
const securityIcon = computed(() => {
  const kind = securityKind.value
  if (kind === 'certificate-error' || kind === 'insecure' || (kind === 'secure' && props.state?.error))
    return Warning16Regular
  if (kind === 'secure')
    return LockClosed16Regular
  return Globe16Regular
})
const securityLabel = computed(() => {
  if (securityKind.value === 'pending')
    return t('desktop.context.browserLoading')
  const security = props.state?.security
  if (!security || security.kind === 'blank')
    return t('desktop.context.browserSecurityBlank')
  if (security.kind === 'certificate-error') {
    if (props.state?.certificate?.status === 'trusted')
      return t('desktop.context.browserCertificateTrusted')
    if (props.state?.certificate?.status === 'expired')
      return t('desktop.context.browserCertificateExpired')
    return t('desktop.context.browserSecurityCertificateError')
  }
  if (props.state?.error)
    return t('desktop.browser.siteConnectionFailed')
  if (security.kind === 'insecure')
    return t('desktop.context.browserSecurityInsecure')
  if (security.kind === 'local') {
    return t(security.origin.startsWith('http://')
      ? 'desktop.context.browserSecurityLocalHttp'
      : 'desktop.context.browserSecurityLocal')
  }
  return t('desktop.context.browserSecuritySecure')
})
const siteInfoOpen = shallowRef(false)
watch([
  () => props.state?.sessionId,
  () => props.state?.pageId,
  () => props.state?.profileMode,
  () => props.state?.security.origin,
  () => props.state?.status,
  () => props.state?.visible,
  securityKind,
], () => siteInfoOpen.value = false)
const isLoading = computed(() => props.state?.status === 'loading')
const isIncognito = computed(() => props.state?.profileMode === 'incognito')
const menuIconByAction = {
  'capture-screenshot': { component: Camera20Regular },
  'close-devtools': { name: 'browserDevToolsActive' },
  'find-in-page': { component: Search20Regular },
  'new-incognito-tab': { component: TabInPrivate20Regular },
  'open-private-url': { component: TabInPrivate20Regular },
  'move-to-window': { component: DetachWindowIcon },
  'open-devtools': { name: 'browserDevTools' },
  'open-external': { component: Open20Regular },
  'show-file-in-folder': { component: FolderOpen20Regular },
} satisfies Record<BrowserToolbarMenuActionKey, { name: DesktopIconName } | { component: Component }>
const actions = computed(() => getBrowserToolbarMenuActions({
  canDetach: props.canDetach,
  busyAction: props.busyAction,
  devToolsOpen: props.state?.devToolsOpen ?? false,
  findDisabled: props.state?.status !== 'ready' || props.picking,
  incognito: isIncognito.value,
  url: props.state?.url ?? 'about:blank',
}))
const menuOptions = computed<DropdownOption[]>(() => {
  return [{
    key: 'browser-zoom',
    type: 'render',
    render: () => h(DesktopBrowserZoomControls, {
      language: props.language,
      zoomFactor: props.state?.zoomFactor ?? 1,
      disabled: !props.state || props.busyAction !== null,
      onZoom: factor => emit('zoom', factor),
    }),
  }, { key: 'browser-zoom-divider', type: 'divider' }, ...actions.value.flatMap((action, index): DropdownOption[] => [
    ...(index === 1
      ? [{ key: 'browser-profile-divider', type: 'divider' as const }]
      : []),
    {
      disabled: action.disabled,
      icon: () => h(DesktopIcon, { 'aria-hidden': true, ...menuIconByAction[action.key] }),
      key: action.key,
      label: t(action.labelKey),
      children: action.key === 'capture-screenshot'
        ? [
            { key: 'draft', label: t('desktop.browser.screenshotToDraft') },
            { key: 'clipboard', label: t('desktop.browser.screenshotClipboard') },
            { key: 'file', label: t('desktop.browser.screenshotFile') },
          ]
        : undefined,
      props: action.checked === undefined
        ? undefined
        : {
            'role': 'menuitemcheckbox',
            'aria-checked': action.checked,
            'aria-disabled': action.disabled,
          },
    },
  ])]
})

function handleMenuAction(value: string | number): void {
  if (value === 'file' || value === 'clipboard' || value === 'draft') {
    if (actions.value.some(action => action.key === 'capture-screenshot' && !action.disabled))
      emit('screenshot', value)
    return
  }
  const action = actions.value.find(action => action.key === value)
  if (action && !action.disabled)
    emit('menu', action.key)
}

function toggleLoading(): void {
  if (isLoading.value)
    emit('stop')
  else
    emit('reload')
}

function togglePick(): void {
  pickTooltip.value?.setShow(false)
  emit('pick')
}

function selectAddress(event: FocusEvent): void {
  ;(event.currentTarget as HTMLInputElement).select()
}
</script>

<template>
  <form
    class="desktop-browser-toolbar relative z-2 flex min-w-0 w-full h-13 flex-none items-center gap-[0.375rem] bg-surface p-2"
    :class="{ 'desktop-browser-toolbar--incognito': isIncognito, 'desktop-browser-toolbar--control': $slots.control }"
    :aria-label="t('desktop.context.browserToolbar')"
    novalidate
    @submit.prevent="emit('navigate')"
  >
    <span v-if="picking" class="flex flex-none items-center gap-1 px-1 text-[12px] text-accent-text" role="status">
      <span class="desktop-browser-toolbar__pick-label">{{ t('desktop.context.browserPickHint') }}</span>
      <kbd class="border border-solid border-accent-border rounded-[3px] px-1 text-[10px] leading-[16px] font-sans">Esc</kbd>
    </span>
    <ContentWindowTooltip v-if="!picking" placement="top">
      <template #trigger>
        <button
          class="desktop-browser-toolbar__action grid w-9 h-9 flex-none place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer ui-focus-ring disabled:cursor-default disabled:opacity-40"
          data-testid="browser-back"
          type="button"
          :aria-label="t('desktop.context.browserBack')"
          :disabled="!state?.canGoBack"
          @click="emit('back')"
        >
          <DesktopIcon aria-hidden="true" :component="ArrowLeft16Regular" />
        </button>
      </template>
      <span role="tooltip">{{ t('desktop.context.browserBack') }}</span>
    </ContentWindowTooltip>
    <ContentWindowTooltip v-if="!picking" placement="top">
      <template #trigger>
        <button
          class="desktop-browser-toolbar__action grid w-9 h-9 flex-none place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer ui-focus-ring disabled:cursor-default disabled:opacity-40"
          data-testid="browser-forward"
          type="button"
          :aria-label="t('desktop.context.browserForward')"
          :disabled="!state?.canGoForward"
          @click="emit('forward')"
        >
          <DesktopIcon aria-hidden="true" :component="ArrowRight16Regular" />
        </button>
      </template>
      <span role="tooltip">{{ t('desktop.context.browserForward') }}</span>
    </ContentWindowTooltip>
    <label class="desktop-browser-toolbar__label absolute w-[1px] h-[1px] overflow-hidden whitespace-nowrap" :for="addressId">
      {{ t('desktop.context.browserAddressLabel') }}
    </label>
    <div
      class="desktop-browser-toolbar__address-shell flex min-w-0 h-9 flex-1 items-center border-1 border-solid border-transparent rounded-[0.625rem] bg-subtle focus-within:outline-solid focus-within:outline-2 focus-within:outline-focus focus-within:outline-offset-[-2px] hover:border-border focus-within:border-transparent focus-within:bg-surface"
      :data-security-kind="securityKind"
    >
      <ContentWindowPopover v-model:show="siteInfoOpen" over-browser trigger="manual" placement="bottom-start" :show-arrow="false" :animated="false">
        <template #trigger="anchorProps">
          <ContentWindowTooltip placement="top" :disabled="siteInfoOpen">
            <template #trigger>
              <button
                v-bind="anchorProps" type="button" :disabled="!state" data-testid="browser-security"
                class="desktop-browser-toolbar__security grid w-8 h-8 flex-none place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer hover:bg-hover ui-focus-ring"
                :aria-label="t('desktop.browser.siteInfo')" :aria-description="securityLabel" :aria-expanded="siteInfoOpen"
                @click="siteInfoOpen = !siteInfoOpen"
              >
                <DesktopIcon aria-hidden="true" :component="securityIcon" />
              </button>
            </template>
            <span role="tooltip">{{ securityLabel }}</span>
          </ContentWindowTooltip>
        </template>
        <DesktopBrowserSiteInfo v-if="siteInfoOpen && state" :state="state" :language="language" :security-label="securityLabel" @close="siteInfoOpen = false" />
      </ContentWindowPopover>
      <input
        :id="addressId"
        ref="addressInput"
        v-model="address"
        :disabled="!state"
        class="desktop-browser-toolbar__address min-w-0 h-full flex-1 border-0 bg-transparent text-strong text-[0.78rem] pt-0 pr-[0.625rem] pb-0 pl-0"
        data-testid="browser-address"
        autocomplete="off"
        inputmode="url"
        name="browser-address"
        :placeholder="t('desktop.context.browserAddressPlaceholder')"
        spellcheck="false"
        type="text"
        @focus="selectAddress"
      >
    </div>
    <ContentWindowTooltip v-if="isIncognito" placement="top">
      <template #trigger>
        <span
          class="desktop-browser-toolbar__incognito flex h-8 flex-none items-center gap-[0.3rem] rounded-[0.375rem] text-fg text-[0.72rem] font-600 py-0 px-[0.375rem] whitespace-nowrap"
          data-testid="browser-incognito-indicator"
        >
          <DesktopIcon aria-hidden="true" :component="TabInPrivate20Regular" />
          <span>{{ t('desktop.context.browserIncognito') }}</span>
        </span>
      </template>
      <span role="tooltip">{{ t('desktop.context.browserIncognitoHint') }}</span>
    </ContentWindowTooltip>
    <ContentWindowTooltip placement="top">
      <template #trigger>
        <button
          class="desktop-browser-toolbar__action grid w-9 h-9 flex-none place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer ui-focus-ring disabled:cursor-default disabled:opacity-40"
          data-testid="browser-reload-stop"
          type="button"
          :aria-label="t(isLoading ? 'desktop.context.browserStop' : 'desktop.context.browserReload')"
          :disabled="!state || (!isLoading && state.url === 'about:blank')"
          @click="toggleLoading"
        >
          <DesktopIcon
            aria-hidden="true"
            :component="isLoading ? Stop16Regular : ArrowClockwise16Regular"
          />
        </button>
      </template>
      <span role="tooltip">
        {{ t(isLoading ? 'desktop.context.browserStop' : 'desktop.context.browserReload') }}
      </span>
    </ContentWindowTooltip>
    <ContentWindowTooltip ref="pickTooltip" placement="top">
      <template #trigger>
        <button
          class="desktop-browser-toolbar__action grid w-9 h-9 flex-none place-items-center border-0 rounded-icon bg-transparent text-muted cursor-pointer ui-focus-ring disabled:cursor-default disabled:opacity-40" :class="{ 'desktop-browser-toolbar__action--picking': picking }"
          data-testid="browser-pick-element" type="button" :disabled="pickDisabled"
          :aria-pressed="Boolean(picking)" :aria-label="picking ? t('desktop.context.browserCancelPick') : pickLabel || t('desktop.context.browserPickElement')"
          @click="togglePick"
        >
          <DesktopIcon name="browserPickElement" />
        </button>
      </template>
      <span role="tooltip">{{ picking ? t('desktop.context.browserCancelPick') : pickLabel || t('desktop.context.browserPickElement') }}</span>
    </ContentWindowTooltip>
    <slot name="control" />
    <DesktopBrowserToolbarMenu :key="downloads?.sessionId" :language="language" :options="menuOptions" :downloads="downloads" @select="handleMenuAction" />
  </form>
</template>

<style scoped lang="scss">
.desktop-browser-toolbar--incognito {
  background: color-mix(in srgb, var(--buddy-surface-subtle) 82%, #4d4267 18%);
}

.desktop-browser-toolbar__label {
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
}

.desktop-browser-toolbar__action:not(:disabled):hover {
  background: var(--buddy-state-hover);
  color: var(--buddy-text-strong);
}

.desktop-browser-toolbar__action--picking {
  background: var(--buddy-accent-surface-subtle);
  color: var(--buddy-accent-text);
}

.desktop-browser-toolbar__address-shell[data-security-kind='certificate-error']
  .desktop-browser-toolbar__security,
.desktop-browser-toolbar__address-shell[data-security-kind='insecure']
  .desktop-browser-toolbar__security {
  color: var(--buddy-status-danger-text);
}

.desktop-browser-toolbar__address {
  outline: 0;
}

@container (min-width: 26rem) and (max-width: 30rem) {
  .desktop-browser-toolbar--control {
    gap: 0.1875rem;
    padding-inline: 0.3125rem;

    :deep(.desktop-browser-toolbar__action) {
      width: 1.875rem;
      height: 1.875rem;
    }
  }
}

@container (max-width: 26rem) {
  .desktop-browser-toolbar {
    gap: 0.125rem;
    padding-inline: 0.25rem;
  }

  .desktop-browser-toolbar :deep(.desktop-browser-toolbar__action) {
    width: 1.75rem;
    height: 1.75rem;
  }

  .desktop-browser-toolbar__incognito span {
    display: none;
  }
}

@container (max-width: 22rem) {
  .desktop-browser-toolbar__pick-label {
    position: absolute;
    clip-path: inset(50%);
  }
}

@container (max-width: 23rem) {
  .desktop-browser-toolbar--control {
    gap: 0;
    padding-inline: 0.125rem;

    .desktop-browser-toolbar__security {
      width: 1.375rem;
    }

    .desktop-browser-toolbar__address {
      padding-right: 0.25rem;
      font-size: 0.71875rem;
    }
  }
}

@container (max-width: 20rem) {
  .desktop-browser-toolbar--control :deep(.desktop-browser-toolbar__action) {
    width: 1.5rem;
    height: 1.5rem;
  }
}

@media (max-width: 1180px) {
  .desktop-browser-toolbar__incognito span {
    display: none;
  }
}
</style>
