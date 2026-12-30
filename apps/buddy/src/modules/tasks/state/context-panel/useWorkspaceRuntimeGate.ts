import type { ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { WorkspaceRuntimeCacheResult, WorkspaceRuntimeTarget } from '@buddy-shared/releases/workspaceRuntime'
import type { RuntimeAccessRequest, RuntimeAccessResult } from '@buddy-shared/spaces/workspaceRuntimeAccess'
import type { Ref } from 'vue'
import type { TaskContextTab, TaskFilesContextTab } from '../../model/context-panel/taskContextPanel'
import type { UseTaskContextPanelOptions } from './typing'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { onScopeDispose, shallowReactive, shallowRef, watch, watchEffect } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

type Binding = Omit<RuntimeAccessRequest, 'install' | 'feature'>
type Feature = NonNullable<RuntimeAccessRequest['feature']>
type OptionalUpdate = Extract<RuntimeAccessResult, { status: 'ready' }>['optionalUpdate']
type Failure = Extract<WorkspaceRuntimeCacheResult | RuntimeAccessResult, { status: 'failed' }>['reason']
export interface RuntimeGate {
  name: string
  binding: Binding
  feature?: Feature
  requiredFeature?: Feature
  optionalUpdate?: OptionalUpdate
  cached?: boolean
  target?: WorkspaceRuntimeTarget
  action?: 'install' | 'update' | 'repair'
  error?: Failure
  progress?: number
  stage: 'check' | 'download' | 'import' | 'prepare' | 'blocked' | 'ready'
}

function bindingFor(tab: TaskContextTab) {
  return tab.kind === 'files' ? tab.target : tab.kind === 'terminal' ? tab.runtimeTarget : undefined
}

function key({ spaceId, directoryId, revision }: Binding) {
  return JSON.stringify([spaceId, directoryId, revision])
}

export function remoteProgramTarget(installed: readonly ExtensionStatus[], view?: WorkbenchView, owner?: TaskFilesContextTab) {
  if (view?.resource.scheme !== 'extension' || view.location !== 'context' || view.placement || view.interactionId)
    return
  const { extensionId, launcherId, viewType, directory, resource } = view.resource.data
  if (typeof launcherId !== 'string' || viewType !== view.type || resource)
    return
  const plugin = installed.find(item => item.manifest.id === extensionId && item.enabled && item.compatible && !['blocked', 'failed'].includes(item.state))
  if (!plugin?.manifest.permissions.remotePrograms?.length)
    return
  const launcher = plugin.manifest.contributes.launchers.find(item => item.id === launcherId && item.view === view.type)
  if (!launcher?.target || (launcher.target === 'files.sidebar') !== !!owner)
    return
  const target = spaceFileTargetSchema.safeParse(directory)
  if (!target.success || target.data.path)
    return
  if (owner && (view.state.contextTabId !== owner.id || view.state.sidebar !== launcherId || key(owner.target) !== key(target.data)))
    return
  return target.data
}

export function useWorkspaceRuntimeGate(spaces: UseTaskContextPanelOptions['spaces'], tabs: Readonly<Ref<readonly TaskContextTab[]>>) {
  const gates = shallowReactive(new Map<string, RuntimeGate>())
  const features = new Set<RuntimeGate>()
  const downloads = new Map<WorkspaceRuntimeTarget, Promise<WorkspaceRuntimeCacheResult>>()
  watchEffect(() => {
    const live = new Set(tabs.value.flatMap((tab) => {
      const binding = bindingFor(tab)
      return binding ? [key(binding)] : []
    }))
    for (const id of gates.keys()) {
      if (!live.has(id))
        gates.delete(id)
    }
  })
  onScopeDispose(() => {
    gates.clear()
    features.clear()
  })

  function canLoadFiles(tab: Extract<TaskContextTab, { kind: 'files' }>) {
    const space = spaces.value.find(item => item.id === tab.target.spaceId)
    return !linuxWorkspaceOf(space) || gates.get(key(tab.target))?.stage === 'ready'
  }

  function createGate({ spaceId, directoryId, revision }: Binding) {
    const workspace = linuxWorkspaceOf(spaces.value.find(space => space.id === spaceId))
    if (!workspace)
      return
    const name = 'alias' in workspace ? `SSH · ${workspace.name ?? workspace.alias}` : `WSL · ${workspace.distributionName}`
    return shallowReactive<RuntimeGate>({ binding: { spaceId, directoryId, revision }, name, stage: 'blocked' })
  }

  function gateFor(tab: TaskContextTab) {
    const target = bindingFor(tab)
    if (!target)
      return
    const id = key(target)
    const existing = gates.get(id)
    if (existing)
      return existing
    const gate = createGate(target)
    if (gate) {
      gates.set(id, gate)
      void run(gate)
    }
    return gate
  }

  function useFeatureGate(target: () => Binding | undefined, mode: () => Feature | 'optional' | undefined) {
    const current = shallowRef<RuntimeGate>()
    watch([() => target()?.spaceId, () => target()?.directoryId, () => target()?.revision, mode], ([spaceId, directoryId, revision, feature], _, cleanup) => {
      current.value = undefined
      if (!feature || !spaceId || !directoryId || !revision)
        return
      const gate = createGate({ spaceId, directoryId, revision })
      if (!gate)
        return
      if (feature === 'optional') {
        const update = gates.get(key(gate.binding))?.optionalUpdate
        if (!update)
          return
        gate.optionalUpdate = update
        gate.target = update.target
        gate.action = 'update'
      }
      else {
        gate.feature = feature
      }
      features.add(gate)
      cleanup(() => features.delete(gate))
      current.value = gate
      if (gate.feature)
        void run(gate)
    }, { immediate: true })
    return current
  }

  async function run(gate: RuntimeGate, local = false) {
    const live = () => gates.get(key(gate.binding)) === gate || features.has(gate)
    if (!live() || gate.stage !== 'blocked')
      return
    const install = gate.action ? gate.target : undefined
    const archive = local ? gate.target : gate.action === 'install' && gate.cached ? undefined : install
    const previous = gate.error
    gate.error = undefined
    gate.progress = undefined
    gate.stage = 'check'
    try {
      const api = requireDesktopApi().app.workspaceRuntime
      if (archive) {
        gate.stage = local ? 'import' : 'download'
        let job = !local && downloads.get(archive)
        if (!job) {
          job = api.manage({ type: local ? 'import' : 'download', target: archive }, (percent) => {
            if (local) {
              gate.progress = percent
            }
            else {
              for (const item of [...gates.values(), ...features]) {
                if (item.target === archive && item.stage === 'download')
                  item.progress = percent
              }
            }
          })
          if (!local) {
            job = job.finally(() => downloads.delete(archive))
            downloads.set(archive, job)
          }
        }
        const result = await job
        if (!live())
          return
        if (result.status !== 'done') {
          gate.stage = 'blocked'
          gate.error = result.status === 'failed' ? result.reason : previous
          return
        }
        gate.progress = undefined
      }
      if (install)
        gate.stage = 'prepare'
      const result = await api.access({ ...gate.binding, ...(gate.feature && { feature: gate.feature }), ...(install && { install }) })
      if (!live())
        return
      gate.stage = result.status === 'ready' ? 'ready' : 'blocked'
      if (result.status === 'ready') {
        const base = gates.get(key(gate.binding))
        if (gate.optionalUpdate && result.optionalUpdate) {
          gate.stage = 'blocked'
          gate.optionalUpdate = result.optionalUpdate
          gate.action = 'update'
          gate.target = result.optionalUpdate.target
        }
        if (base && (base === gate || install || gate.optionalUpdate || result.optionalUpdate))
          base.optionalUpdate = result.optionalUpdate
      }
      else if (result.status === 'failed') {
        gate.cached = false
        gate.error = result.reason
        gate.target = result.target
        if (!result.target || result.reason === 'unsupported')
          gate.action = undefined
      }
      else {
        gate.cached = result.status === 'install' && result.cached === true
        gate.requiredFeature = result.status === 'update' ? result.feature : undefined
        gate.target = result.target
        gate.action = result.status
      }
    }
    catch {
      if (live()) {
        gate.stage = 'blocked'
        gate.error = 'connection'
      }
    }
  }

  return { gateFor, useFeatureGate, canLoadFiles, run }
}
