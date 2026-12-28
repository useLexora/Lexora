<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { ConnectionKind, ConnectionNode } from '../model/connectionGraph'
import { Dismiss20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { NAlert, NButton, NScrollbar } from 'naive-ui'
import { computed, onMounted, shallowRef, useTemplateRef } from 'vue'
import { useRoute } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import { useConnections } from '../connectionsContext'
import { mobileNode, sshNode } from '../model/connectionNodes'
import { useIncomingConnections } from '../state/useIncomingConnections'
import { useWorkspaceConnections } from '../state/useWorkspaceConnections'
import ConnectionMap from '../widgets/ConnectionMap.vue'
import ConnectionToolbar from '../widgets/ConnectionToolbar.vue'
import LocalConnectionDetails from '../widgets/LocalConnectionDetails.vue'
import MobilePairingView from '../widgets/MobilePairingView.vue'
import PairedDeviceDetails from '../widgets/PairedDeviceDetails.vue'
import ConnectionRuntimeDetails from '../widgets/runtime/ConnectionRuntimeDetails.vue'
import ConnectionWslDetails from '../widgets/runtime/ConnectionWslDetails.vue'
import ConnectionWslDialog from '../widgets/runtime/ConnectionWslDialog.vue'
import ConnectionSshDetails from '../widgets/ssh/ConnectionSshDetails.vue'
import ConnectionSshDialog from '../widgets/ssh/ConnectionSshDialog.vue'

const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { api, incomingAllowed, hostName, platform, ssh } = useConnections()
const incoming = useIncomingConnections()
const { devices, status, busy, disabled, accepting, unavailable } = incoming
const workspace = useWorkspaceConnections()
const { wslSupported, runtimeReady, packages, inspecting } = workspace
const page = shallowRef<'map' | 'pair'>('map')
const dialog = shallowRef<'ssh' | 'wsl' | 'enable'>()
const selectedId = shallowRef<string | undefined>(useRoute().query.runtime === '1' ? 'runtime' : undefined)
const highlight = shallowRef<string>()
const toolbar = useTemplateRef<InstanceType<typeof ConnectionToolbar>>('toolbar')
const platformName = computed(() => ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[platform.value])
const runtime = computed<ConnectionNode>(() => {
  const node = { kind: 'runtime', id: 'runtime', name: t('connections.runtime') } as const
  if (inspecting.value)
    return { ...node, status: 'idle', description: t('connectionRuntime.loading') }
  const entries = packages.value
  if (!entries.length || entries.some(entry => entry.status === 'unavailable'))
    return { ...node, status: 'error', description: t('connectionRuntime.failed') }
  if (entries.some(entry => entry.status === 'invalid'))
    return { ...node, status: 'error', description: t('connectionRuntime.invalid') }
  if (entries.some(entry => entry.status === 'update'))
    return { ...node, status: 'update', description: t('connectionRuntime.update') }
  if (runtimeReady.value)
    return { ...node, status: 'active', description: t('connections.cached') }
  return { ...node, status: 'missing', description: t('connections.onDemand') }
})
const nodes = computed<ConnectionNode[]>(() => [
  { kind: 'local', id: 'local', name: hostName.value, description: `${t('connections.local')} · ${platformName.value} · ${t(incomingAllowed.value ? 'desktop.settings.devices.enable' : 'connections.paused')}`, status: incomingAllowed.value ? 'active' : 'idle' },
  runtime.value,
  ...devices.value.map(device => mobileNode(device, unavailable.value ? null : accepting.value, t)),
  ...ssh.hosts.value.map(host => sshNode(host, ssh.pending.get(host.alias) === 'test', ssh.results.get(host.alias), t)),
  ...workspace.distributions.value.map((distribution): ConnectionNode => {
    const ready = workspace.ready(distribution.id)
    return { kind: 'wsl', id: `wsl:${distribution.id}`, distribution, name: distribution.name, description: `WSL 2 · ${t(ready ? 'connectionRuntime.wsl.prepared' : 'connectionRuntime.wsl.unknown')}`, status: ready ? 'active' : 'idle' }
  }),
])
const selected = computed(() => nodes.value.find(node => node.id === selectedId.value))
const titles = computed<Record<ConnectionKind, string>>(() => ({
  local: t('connections.local'),
  runtime: t('connections.runtime'),
  mobile: t('desktop.settings.devices.title'),
  ssh: t('desktop.ssh.host'),
  wsl: 'WSL',
}))

function select(id?: string) {
  selectedId.value = id
  if (id)
    toolbar.value?.clear()
}

function pair() {
  if (!incomingAllowed.value) {
    dialog.value = 'enable'
    return
  }
  selectedId.value = undefined
  highlight.value = undefined
  page.value = 'pair'
}

async function enableAndPair() {
  if (await incoming.configure(true) && incomingAllowed.value) {
    dialog.value = undefined
    pair()
  }
  return false
}

function finishPairing(deviceId?: string) {
  page.value = 'map'
  select(deviceId ? `mobile:${deviceId}` : undefined)
}

async function addedSsh(host: SshHostOption) {
  dialog.value = undefined
  await Promise.all([ssh.refreshVerified(host), workspace.refreshRuntime()])
  select(`ssh:${host.alias}`)
}

function addedWsl(id: string) {
  dialog.value = undefined
  select(`wsl:${id}`)
}

useEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || dialog.value || event.defaultPrevented || event.isComposing || document.querySelector('[aria-modal="true"], .n-popconfirm, .n-dropdown-menu'))
    return
  if (page.value === 'pair')
    finishPairing()
  else if (selected.value)
    select()
})

onMounted(() => {
  void ssh.refresh()
  void workspace.refresh()
})
</script>

<template>
  <section class="connections flex flex-col min-w-0 min-h-0 flex-1 overflow-hidden text-fg" data-testid="private-network-settings">
    <MobilePairingView v-if="page === 'pair'" :state="incoming" @finish="finishPairing" />
    <template v-else>
      <ConnectionToolbar
        ref="toolbar" :nodes="nodes" :disabled="disabled" :busy="busy" :wsl-supported="wslSupported" :active="!dialog"
        @pair="pair" @add="dialog = $event" @preview="highlight = $event" @select="select" @configure="incoming.configure"
      />
      <NAlert v-if="unavailable || status?.errorCode" type="warning" :show-icon="false" role="alert">
        {{ unavailable || !status?.errorCode ? t('desktop.settings.devices.unavailable') : t(`desktop.settings.devices.error.${status.errorCode}`) }}
        <NButton v-if="unavailable" size="small" text class="ml-3" @click="incoming.refresh()">
          {{ t('desktop.wsl.retry') }}
        </NButton>
        <NButton v-else-if="status?.errorCode === 'TLS_IDENTITY_UNAVAILABLE'" text class="ml-3" @click="select('local')">
          {{ t('desktop.settings.devices.reset') }}
        </NButton>
      </NAlert>
      <NAlert v-if="ssh.listFailed.value" type="warning" :show-icon="false" role="alert">
        {{ t('desktop.ssh.listFailed') }}
        <NButton text class="ml-3" @click="ssh.refresh">
          {{ t('desktop.wsl.retry') }}
        </NButton>
      </NAlert>
      <NAlert v-if="workspace.listFailed.value" type="warning" :show-icon="false" role="alert">
        {{ t('desktop.wsl.listFailed') }}
        <NButton text class="ml-3" @click="workspace.refreshWsl">
          {{ t('desktop.wsl.retry') }}
        </NButton>
      </NAlert>
      <div class="relative flex min-h-0 flex-1 overflow-hidden">
        <ConnectionMap :nodes="nodes" :selected="selected?.id" :highlight="highlight" @select="select" />
        <aside v-if="selected" :key="selected.id" class="inspector flex flex-none flex-col min-h-0 bg-surface border-l border-l-solid border-l-border" :aria-label="titles[selected.kind]" data-testid="connection-details">
          <header class="flex flex-none items-center gap-2 px-5 h-14 border-b border-b-solid border-b-border">
            <h2 class="m-0 text-[15px] font-600">
              {{ titles[selected.kind] }}
            </h2>
            <DesktopExperimentalTag v-if="selected.kind === 'ssh' || selected.kind === 'wsl'" :language="language" />
            <NButton class="ml-auto buddy-icon-button" quaternary size="small" :aria-label="t('common.close')" @click="select()">
              <DesktopIcon :component="Dismiss20Regular" />
            </NButton>
          </header>
          <NScrollbar>
            <div class="p-5">
              <LocalConnectionDetails v-if="selected.kind === 'local'" :state="incoming" :platform="platformName" @pair="pair" />
              <PairedDeviceDetails v-else-if="selected.kind === 'mobile'" :node="selected" :disabled="disabled" @revoke="deviceId => incoming.act(() => api.revoke({ deviceId }))" />
              <ConnectionSshDetails v-else-if="selected.kind === 'ssh'" :host="selected.host" :state="ssh" :language="language" @added="addedSsh" @removed="select()" />
              <ConnectionWslDetails v-else-if="selected.kind === 'wsl'" :distribution="selected.distribution" :state="workspace" :language="language" />
              <ConnectionRuntimeDetails v-else :state="workspace" :language="language" />
            </div>
          </NScrollbar>
        </aside>
      </div>
    </template>
    <ConnectionSshDialog v-if="dialog === 'ssh'" :language="language" :state="ssh" @close="dialog = undefined" @added="addedSsh" />
    <ConnectionWslDialog v-if="dialog === 'wsl'" :language="language" :state="workspace" @close="dialog = undefined" @added="addedWsl" />
    <ContentWindowModal
      :show="dialog === 'enable'" preset="dialog" :show-icon="false" :title="t('connections.allowTitle')" :content="t('connections.allowDetail')"
      :negative-text="t('common.cancel')" :positive-text="t('connections.allowPair')" :loading="busy" :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy"
      @positive-click="enableAndPair" @update:show="show => { if (!show && !busy) dialog = undefined }"
    />
  </section>
</template>

<style scoped lang="scss">
.connections {
  container-type: inline-size;
  --map-bg: color-mix(in srgb, var(--buddy-accent-solid) 3%, var(--buddy-surface-base));
  --map-grid: color-mix(in srgb, var(--buddy-accent-text) 17%, transparent);
  --map-halo: color-mix(in srgb, var(--buddy-accent-text) 3%, transparent);
  --map-wash: color-mix(in srgb, var(--buddy-accent-text) 11%, transparent);
  background-color: var(--map-bg);
  background-image: radial-gradient(ellipse at 50% 48%, var(--map-halo), transparent 60%), radial-gradient(var(--map-grid) 0.9px, transparent 1.3px);
  background-size: auto, 23px 23px;
}

.inspector {
  width: clamp(330px, 27cqw, 394px);
  max-width: 100%;
}

@container (max-width: 990px) {
  .inspector {
    position: absolute;
    z-index: 2;
    inset: 0 0 0 auto;
    width: min(356px, 100%);
  }
}
</style>
