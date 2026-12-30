<script setup lang="ts">
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { DeviceTerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { DropdownOption, MessageReactive } from 'naive-ui'
import type { ConnectionKind, ConnectionNode, Point } from '../model/connectionGraph'
import type { ActionableConnectionNode, ConnectionTaskPlan } from '../model/connectionNodeMenu'
import { Add20Regular, Dismiss20Regular, Folder20Regular, WindowConsole20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { NAlert, NButton, NDropdown, NScrollbar, NSpin, useMessage } from 'naive-ui'
import { computed, defineAsyncComponent, h, onMounted, onScopeDispose, shallowReactive, shallowRef, useTemplateRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshSessionDialog from '@/shared/ui/ssh/SshSessionDialog.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import { useContextMenu } from '@/shared/ui/useContextMenu'
import { useConnections } from '../connectionsContext'
import { isActionableConnectionNode, nodeTerminalTarget, planNodeNewTask } from '../model/connectionNodeMenu'
import { mobileNode, sshNode } from '../model/connectionNodes'
import { useIncomingConnections } from '../state/useIncomingConnections'
import ConnectionToolbar from '../widgets/ConnectionToolbar.vue'
import LocalConnectionDetails from '../widgets/LocalConnectionDetails.vue'
import MobilePairingView from '../widgets/MobilePairingView.vue'
import PairedDeviceDetails from '../widgets/PairedDeviceDetails.vue'
import ConnectionRuntimeDetails from '../widgets/runtime/ConnectionRuntimeDetails.vue'
import ConnectionWslConfirm from '../widgets/runtime/ConnectionWslConfirm.vue'
import ConnectionWslDetails from '../widgets/runtime/ConnectionWslDetails.vue'
import ConnectionWslDialog from '../widgets/runtime/ConnectionWslDialog.vue'
import ConnectionSshDetails from '../widgets/ssh/ConnectionSshDetails.vue'
import ConnectionSshDialog from '../widgets/ssh/ConnectionSshDialog.vue'

// Keep the lazy canvas definition at module scope across route visits.
defineOptions({
  components: { ConnectionMap: defineAsyncComponent(() => import('../widgets/ConnectionMap.vue')) },
})

const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { incomingAllowed, hostName, platform, ssh, workspace, mapState, actions } = useConnections()
const message = useMessage()
const incoming = useIncomingConnections()
const { devices, status, busy, disabled, revokeDisabled, accepting, unavailable } = incoming
const { wslSupported, runtimeReady, packages, inspecting } = workspace
const inspector = useTemplateRef<HTMLElement>('inspector')
const listsReady = shallowRef(false)
const mapReady = computed(() => !!mapState.viewport || (listsReady.value && incoming.loaded.value))
const page = shallowRef<'map' | 'pair'>('map')
const dialog = shallowRef<'ssh' | 'wsl' | 'enable'>()
const selectedId = shallowRef<string | undefined>(useRoute().query.runtime === '1' ? 'runtime' : undefined)
const highlight = shallowRef<string>()
const contextMenu = useContextMenu<ActionableConnectionNode>()
const menuTaskPlan = shallowRef<ConnectionTaskPlan | null>(null)
const openingTerminals = shallowReactive(new Set<string>())
const terminalAuth = shallowRef<{ nodeId: string, alias: string, name: string, target: Extract<DeviceTerminalTarget, { kind: 'ssh' }> } | null>(null)
const terminalWsl = shallowRef<{ nodeId: string, distribution: WslDistribution } | null>(null)
const toolbar = useTemplateRef<InstanceType<typeof ConnectionToolbar>>('toolbar')
let disposed = false
onScopeDispose(() => {
  disposed = true
})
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
  ...ssh.hosts.value.map((host): ConnectionNode => {
    const node = sshNode(host, ssh.pending.get(host.alias) === 'test', ssh.results.get(host.alias), t)
    return ssh.listFailed.value ? { ...node, status: 'error', description: t('desktop.ssh.listFailed') } : node
  }),
  ...workspace.distributions.value.map((distribution): ConnectionNode => {
    const ready = workspace.ready(distribution.id)
    return { kind: 'wsl', id: `wsl:${distribution.id}`, distribution, name: distribution.name, description: `WSL 2 · ${t(ready ? 'connectionRuntime.wsl.prepared' : 'connectionRuntime.wsl.unknown')}`, status: ready ? 'active' : 'idle' }
  }),
])
const selected = computed(() => nodes.value.find(node => node.id === selectedId.value))
const menuNode = computed<ActionableConnectionNode | null>(() => {
  const original = contextMenu.target.value
  if (!original)
    return null
  const found = nodes.value.find(node => node.id === original.id)
  if (!found || found.kind !== original.kind)
    return null
  if (found.kind === 'ssh' && original.kind === 'ssh' && found.host.binding !== original.host.binding)
    return null
  return found
})
watch([contextMenu.target, actions.spaces], async ([node, spaces], _, onCleanup) => {
  menuTaskPlan.value = null
  if (!node)
    return
  let current = true
  onCleanup(() => {
    current = false
  })
  try {
    const plan = await planNodeNewTask(node, spaces)
    if (current)
      menuTaskPlan.value = plan
  }
  catch {
    if (current) {
      contextMenu.close()
      message.error(t('desktop.command.failed'))
    }
  }
})
const menuDisabled = computed(() => {
  const node = menuNode.value
  if (!node)
    return true
  if (node.kind === 'ssh')
    return ssh.listing.value || ssh.listFailed.value || !node.host.available || !node.host.enabled || !!ssh.pending.get(node.host.alias)
  if (node.kind === 'wsl')
    return workspace.busy.value || workspace.listing.value || workspace.listFailed.value
  return false
})
const menuDropdown = contextMenu.dropdown(() => {
  const node = menuNode.value
  const plan = menuTaskPlan.value
  if (!node || !plan)
    return []
  const unavailableTarget = menuDisabled.value
  const terminalDisabled = unavailableTarget || openingTerminals.has(node.id)
  const taskOption: DropdownOption = plan.kind === 'chooseSpace'
    ? {
        key: 'task',
        label: t('connections.newTask'),
        icon: () => h(DesktopIcon, { component: Add20Regular, size: 16 }),
        disabled: unavailableTarget,
        children: [
          ...plan.spaces.map(space => ({
            key: `space:${space.id}`,
            label: space.name,
            icon: () => actions.renderSpaceIcon?.(space) ?? h(DesktopIcon, { component: Folder20Regular, size: 16 }),
          })),
          { key: 'divider', type: 'divider' as const },
          {
            key: 'create-space',
            label: t('desktop.tasks.createSpaceTitle'),
            icon: () => h(DesktopIcon, { component: Add20Regular, size: 16 }),
          },
        ],
      }
    : {
        key: 'task',
        label: t('connections.newTask'),
        icon: () => h(DesktopIcon, { component: Add20Regular, size: 16 }),
        disabled: unavailableTarget,
      }
  return [
    {
      key: 'terminal',
      label: t('connections.newTerminal'),
      icon: () => h(DesktopIcon, { component: WindowConsole20Regular, size: 16 }),
      disabled: terminalDisabled,
    },
    taskOption,
  ]
})
const titles = computed<Record<ConnectionKind, string>>(() => ({
  local: t('connections.local'),
  runtime: t('connections.runtime'),
  mobile: t('desktop.settings.devices.title'),
  ssh: t('desktop.ssh.host'),
  wsl: 'WSL',
}))

watch([page, dialog], contextMenu.close)

function openContextMenu(node: ConnectionNode, point: Point) {
  if (isActionableConnectionNode(node))
    contextMenu.open(point, node)
}

async function openNodeTerminal(nodeId: string, target: DeviceTerminalTarget, title: string, wsl?: WslDistribution) {
  if (openingTerminals.has(nodeId))
    return
  openingTerminals.add(nodeId)
  const indicator: { current: MessageReactive | null } = { current: null }
  const timer = window.setTimeout(() => {
    if (!disposed)
      indicator.current = message.loading(t('connections.openingTerminal'), { duration: 0 })
  }, 250)
  try {
    const outcome = await actions.openTerminal({ target, title })
    if (disposed)
      return
    if (outcome === 'passwordRequired' && target.kind === 'ssh')
      terminalAuth.value = { nodeId, alias: target.alias, name: title, target }
    else if (outcome === 'wslRuntime' && target.kind === 'wsl' && wsl)
      terminalWsl.value = { nodeId, distribution: wsl }
  }
  finally {
    window.clearTimeout(timer)
    indicator.current?.destroy()
    openingTerminals.delete(nodeId)
  }
}

function continueTerminalAuth() {
  const pending = terminalAuth.value
  terminalAuth.value = null
  if (pending)
    void openNodeTerminal(pending.nodeId, pending.target, pending.name)
}

function continueTerminalWsl() {
  const pending = terminalWsl.value
  terminalWsl.value = null
  if (pending)
    void openNodeTerminal(pending.nodeId, { kind: 'wsl', distributionId: pending.distribution.id }, pending.distribution.name, pending.distribution)
}

function selectMenuAction(key: string | number) {
  const node = menuNode.value
  const plan = menuTaskPlan.value
  const disabled = menuDisabled.value
  contextMenu.close()
  if (!node || !plan || disabled || typeof key !== 'string')
    return
  if (key === 'terminal') {
    void openNodeTerminal(node.id, nodeTerminalTarget(node), node.name, node.kind === 'wsl' ? node.distribution : undefined)
    return
  }
  if (key === 'task') {
    if (plan.kind === 'open')
      void actions.openTaskWindow(plan.spaceId)
    else if (plan.kind === 'createSpace')
      actions.createSpaceForTask(plan.target)
    return
  }
  if (key === 'create-space' && plan.kind === 'chooseSpace') {
    actions.createSpaceForTask(plan.target)
    return
  }
  if (plan.kind === 'chooseSpace' && key.startsWith('space:')) {
    const space = plan.spaces.find(space => space.id === key.slice(6))
    if (space)
      void actions.openTaskWindow(space.id)
  }
}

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
  if (event.key !== 'Escape' || dialog.value || terminalAuth.value || terminalWsl.value || event.defaultPrevented || event.isComposing || document.querySelector('[aria-modal="true"], .n-popconfirm'))
    return
  if (contextMenu.target.value) {
    contextMenu.close()
  }
  else if (!document.querySelector('.n-dropdown-menu')) {
    if (page.value === 'pair')
      finishPairing()
    else if (selected.value)
      select()
  }
})

onMounted(async () => {
  await Promise.all([ssh.refresh(), workspace.refresh()])
  listsReady.value = true
})
</script>

<template>
  <section class="connections flex flex-col min-w-0 min-h-0 flex-1 overflow-hidden text-fg" data-testid="private-network-settings">
    <MobilePairingView v-if="page === 'pair'" :state="incoming" @finish="finishPairing" />
    <div v-show="page === 'map'" class="flex min-h-0 flex-1 flex-col">
      <ConnectionToolbar
        ref="toolbar" :nodes="nodes" :disabled="disabled" :busy="busy" :wsl-supported="wslSupported" :active="page === 'map' && !dialog"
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
        <ConnectionMap v-if="mapReady" :nodes="nodes" :selected="selected?.id" :highlight="highlight" :inspector="inspector" @select="select" @contextmenu="openContextMenu" @dismiss-menu="contextMenu.close" />
        <div v-else class="grid flex-1 place-items-center" aria-busy="true">
          <NSpin :delay="180" />
        </div>
        <NDropdown
          v-bind="menuDropdown"
          placement="bottom-start"
          :menu-props="() => ({ role: 'menu' })"
          :node-props="option => ({ 'role': 'menuitem', 'aria-label': String(option.label ?? '') })"
          @select="selectMenuAction"
          @clickoutside="event => event.button !== 2 && contextMenu.close()"
        />
        <aside v-if="selected" ref="inspector" class="inspector absolute z-2 flex flex-col overflow-hidden rounded-menu bg-raised border border-solid border-border shadow-overlay" :aria-label="titles[selected.kind]" data-testid="connection-details">
          <header class="flex flex-none items-center gap-2 px-5 h-14 border-b border-b-solid border-b-border">
            <h2 class="m-0 text-[15px] font-600">
              {{ titles[selected.kind] }}
            </h2>
            <DesktopExperimentalTag v-if="selected.kind === 'ssh' || selected.kind === 'wsl'" :language="language" />
            <NButton class="ml-auto buddy-icon-button" quaternary size="small" :aria-label="t('common.close')" @click="select()">
              <DesktopIcon :component="Dismiss20Regular" />
            </NButton>
          </header>
          <NScrollbar :key="selected.id">
            <div class="p-5">
              <LocalConnectionDetails v-if="selected.kind === 'local'" :state="incoming" :platform="platformName" @pair="pair" />
              <PairedDeviceDetails v-else-if="selected.kind === 'mobile'" :node="selected" :disabled="revokeDisabled" @revoke="incoming.revoke" />
              <ConnectionSshDetails v-else-if="selected.kind === 'ssh'" :host="selected.host" :state="ssh" :language="language" @added="addedSsh" @removed="select()" />
              <ConnectionWslDetails v-else-if="selected.kind === 'wsl'" :distribution="selected.distribution" :state="workspace" :language="language" />
              <ConnectionRuntimeDetails v-else :state="workspace" :language="language" />
            </div>
          </NScrollbar>
        </aside>
      </div>
    </div>
    <ConnectionSshDialog v-if="dialog === 'ssh'" :language="language" :state="ssh" @close="dialog = undefined" @added="addedSsh" />
    <ConnectionWslDialog v-if="dialog === 'wsl'" :language="language" :state="workspace" @close="dialog = undefined" @added="addedWsl" />
    <SshSessionDialog v-if="terminalAuth" :key="terminalAuth.alias" :alias="terminalAuth.alias" :name="terminalAuth.name" :language="language" @close="terminalAuth = null" @connected="continueTerminalAuth" />
    <ConnectionWslConfirm v-if="terminalWsl" :key="terminalWsl.distribution.id" :state="workspace" :language="language" :distribution="terminalWsl.distribution" @close="terminalWsl = null" @added="continueTerminalWsl" />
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
  --inspector-width: clamp(330px, 27cqw, 394px);
  --map-bg: color-mix(in srgb, var(--buddy-accent-solid) 1%, var(--buddy-surface-base));
  background-color: var(--map-bg);
}

.inspector {
  box-sizing: border-box;
  inset: 16px 16px 16px auto;
  width: var(--inspector-width);
  max-width: calc(100% - 32px);
}

@container (max-width: 600px) {
  .inspector {
    bottom: 68px;
  }
}
</style>
