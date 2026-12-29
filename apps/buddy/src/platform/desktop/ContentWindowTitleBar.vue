<script setup lang="ts">
import type { ContentWindow } from './contentWindows'
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { BRAND_ASSET_URLS } from '@/shared/branding/brandAssets'
import { useOptionalDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { contentWindows } from './contentWindows'

const props = defineProps<{ entry?: ContentWindow }>()
const ui = useOptionalDesktopUi()
const language = computed(() => ui?.language.value ?? 'zh-CN')
const { t } = useBuddyI18n(language)
const controls = computed(() => window.lexoraDesktop?.window?.controls ?? 'custom')
const usesNativeWindowControls = computed(() => controls.value !== 'custom')
const isMaximized = shallowRef(false)
const maximizeLabel = computed(() => isMaximized.value
  ? t('desktop.window.restore')
  : t('desktop.window.maximize'))

let stateVersion = 0
if (props.entry) {
  onBeforeUnmount(contentWindows.onStateChanged(props.entry.id, (state) => {
    stateVersion += 1
    isMaximized.value = state.isMaximized
  }))
}

onMounted(async () => {
  if (!props.entry || usesNativeWindowControls.value)
    return
  const snapshotVersion = stateVersion
  try {
    const state = await contentWindows.getState(props.entry.id)
    if (snapshotVersion === stateVersion)
      isMaximized.value = state.isMaximized
  }
  catch {}
})

async function minimize() {
  if (!props.entry)
    return
  try {
    await contentWindows.minimize(props.entry.id)
  }
  catch {}
}

async function toggleMaximize() {
  if (!props.entry)
    return
  try {
    const state = await contentWindows.toggleMaximize(props.entry.id)
    stateVersion += 1
    isMaximized.value = state.isMaximized
  }
  catch {}
}

function closeWindow() {
  if (props.entry)
    void contentWindows.requestClose(props.entry).catch(() => {})
}

function handleDoubleClick() {
  if (controls.value !== 'macos-traffic-lights')
    void toggleMaximize()
}
</script>

<template>
  <header
    class="content-window-title-bar relative h-[var(--buddy-titlebar-height)] flex-none border-b-1 border-b-solid border-b-border bg-canvas text-strong select-none"
    :class="{ 'is-native-controls': usesNativeWindowControls }"
    data-testid="content-window-titlebar"
    data-theme-surface="header"
    @dblclick="handleDoubleClick"
  >
    <div class="content-window-title-bar__safe-area absolute inset-0 flex items-center justify-between gap-2">
      <div class="flex h-full min-w-0 flex-1 items-center gap-2 pl-2.5 pr-2">
        <img
          :src="ui?.appIconUrl?.value ?? BRAND_ASSET_URLS.appIcon"
          alt=""
          draggable="false"
          class="h-4 w-4 flex-none rounded-[4px] object-contain"
          data-testid="content-window-titlebar-icon"
        >
        <slot name="title" />
      </div>

      <div
        v-if="!usesNativeWindowControls"
        class="content-window-title-bar__controls flex h-[var(--buddy-titlebar-height)] flex-none self-center"
        @dblclick.stop
        @mousedown.stop
        @pointerdown.stop
      >
        <button
          :aria-label="t('desktop.window.minimize')"
          class="content-window-title-bar__control grid w-[var(--buddy-titlebar-height)] h-[var(--buddy-titlebar-height)] flex-none place-items-center border-0 rounded-micro bg-transparent text-muted cursor-default hover:(bg-hover text-strong) ui-focus-ring"
          data-testid="content-window-minimize"
          type="button"
          @click="minimize"
        >
          <DesktopIcon data-window-control-icon="minimize" name="windowMinimize" />
        </button>
        <button
          :aria-label="maximizeLabel"
          class="content-window-title-bar__control grid w-[var(--buddy-titlebar-height)] h-[var(--buddy-titlebar-height)] flex-none place-items-center border-0 rounded-micro bg-transparent text-muted cursor-default hover:(bg-hover text-strong) ui-focus-ring"
          data-testid="content-window-maximize"
          type="button"
          @click="toggleMaximize"
        >
          <DesktopIcon
            v-if="isMaximized"
            data-window-control-icon="restore"
            name="windowRestore"
          />
          <DesktopIcon
            v-else
            data-window-control-icon="maximize"
            name="windowMaximize"
          />
        </button>
        <button
          :aria-label="t('desktop.command.window.close')"
          class="content-window-title-bar__control is-close grid w-[var(--buddy-titlebar-height)] h-[var(--buddy-titlebar-height)] flex-none place-items-center border-0 rounded-micro bg-transparent text-muted cursor-default hover:(bg-hover text-strong) ui-focus-ring"
          data-testid="content-window-close"
          type="button"
          @click="closeWindow"
        >
          <DesktopIcon data-window-control-icon="close" name="windowClose" />
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped lang="scss">
.content-window-title-bar {
  -webkit-app-region: drag;
}

.content-window-title-bar.is-native-controls .content-window-title-bar__safe-area {
  left: env(titlebar-area-x, 0px);
  right: auto;
  width: env(titlebar-area-width, 100%);
}

.content-window-title-bar__controls {
  -webkit-app-region: no-drag;
}

.content-window-title-bar__control {
  &.is-close:hover {
    background: var(--buddy-status-danger-solid);
    color: var(--buddy-text-on-accent);
  }

  .desktop-icon {
    width: 1rem;
    height: 1rem;
  }
}
</style>
