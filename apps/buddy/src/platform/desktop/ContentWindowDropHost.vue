<script setup lang="ts">
import type { ContentDragWindow } from './contentWindowDrop'
import { computed, onMounted, onScopeDispose, shallowRef, watch, watchEffect } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon, ExistingWindowIcon, ReturnToMainWindowIcon } from '@/shared/ui/icon/windowTransferIcons'
import { chromeTabDrag } from './chromeTabDrag'
import { contentWindowDrag, vContentWindowDrop } from './contentWindowDrag'
import { contentWindows } from './contentWindows'

const props = defineProps<{ language: string, platform?: string }>()
const { t } = useBuddyI18n(() => props.language)
const hosts = computed<readonly ContentDragWindow[]>(() => [
  { id: 'main', kind: 'main', window },
  ...contentWindows.windows.value.flatMap(entry => entry.kind === 'task' || entry.kind === 'context'
    ? [{ id: entry.id, kind: entry.kind, nativeName: entry.nativeName, window: entry.window }]
    : []),
])
const active = contentWindowDrag.session
const destinations = computed(() => hosts.value.filter((host) => {
  const session = active.value
  if (session?.source.kind !== 'context' || host.kind === 'task')
    return false
  return host.window === session.host.window || session.type === 'native'
}))
const supported = shallowRef<boolean>()
const cursorPreview = shallowRef(false)
let mounted = true
onMounted(async () => {
  const api = window.lexoraDesktop?.contentWindows
  const [available, cursor] = await Promise.all([api?.supportsDragPlacement?.().catch(() => undefined), api?.supportsCursorPreview?.().catch(() => false)])
  if (mounted) {
    cursorPreview.value = cursor === true
    supported.value = available
  }
})
watch([hosts, supported, cursorPreview, () => props.platform], ([windows, capable, cursor, platform]) => {
  contentWindowDrag.configure(windows, cursor)
  const framelessLinux = platform === 'linux' && window.lexoraDesktop?.window.controls === 'custom'
  chromeTabDrag.configure(windows, capable ? window.lexoraDesktop!.contentWindows : null, capable === false && framelessLinux)
}, { immediate: true, flush: 'sync' })
watchEffect((cleanup) => {
  if (!active.value)
    return
  const off = hosts.value.map(host => contentWindowDrag.listen(host))
  cleanup(() => off.forEach(dispose => dispose()))
}, { flush: 'sync' })
onScopeDispose(() => {
  mounted = false
  contentWindowDrag.configure([])
  chromeTabDrag.configure([], null)
})
</script>

<template>
  <template v-if="active">
    <Teleport v-for="host in destinations" :key="host.id" :to="host.window.document.body">
      <div class="fixed z-9999 bottom-5 inset-x-0 flex justify-center pointer-events-none select-none" role="status">
        <div v-if="host.window !== active.host.window" v-content-window-drop="{ kind: active.source.kind }" data-content-drop="window" data-browser-occluder class="content-window-drop flex min-h-10 items-center gap-2 px-3 rounded-control bg-raised text-strong shadow-raised pointer-events-auto">
          <DesktopIcon :component="host.kind === 'main' ? ReturnToMainWindowIcon : ExistingWindowIcon" :size="18" aria-hidden="true" />
          {{ t(host.kind === 'main' ? 'desktop.window.returnDrop' : 'desktop.window.mergeDrop') }}
        </div>
        <div v-else v-content-window-drop="{ kind: active.source.kind, newWindow: true }" data-content-drop="new" data-browser-occluder class="content-window-drop flex min-h-10 items-center gap-2 px-3 rounded-control bg-raised text-strong shadow-raised pointer-events-auto">
          <DesktopIcon :component="DetachWindowIcon" :size="18" aria-hidden="true" />
          {{ t('desktop.window.newDrop') }}
        </div>
      </div>
    </Teleport>
  </template>
</template>

<style scoped lang="scss">
.content-window-drop {
  font-size: 0.8125rem;
  font-weight: 500;
}
.content-window-drop[data-content-drop-active] {
  background: var(--buddy-nav-selected);
  color: var(--buddy-nav-foreground);
}
</style>
