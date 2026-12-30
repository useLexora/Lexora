import type { ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { WorkspaceRuntimeCacheResult, WorkspaceRuntimeTarget } from '@buddy-shared/releases/workspaceRuntime'
import type { RuntimeAccessRequest, RuntimeAccessResult } from '@buddy-shared/spaces/workspaceRuntimeAccess'
import type { Ref } from 'vue'
import type { TaskContextTab, TaskFilesContextTab } from '../../model/context-panel/taskContextPanel'
import type { UseTaskContextPanelOptions } from './typing'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { linuxWorkspaceKey, linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { getActiveSpaceDirectories } from '@buddy-shared/spaces/spaceApi'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch, watchEffect } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

type Binding = Omit<RuntimeAccessRequest, 'install' | 'feature'>
type Feature = NonNullable<RuntimeAccessRequest['feature']>
type OptionalUpdate = Extract<RuntimeAccessResult, { status: 'ready' }>['optionalUpdate']
type Failure = Extract<WorkspaceRuntimeCacheResult | RuntimeAccessResult, { status: 'failed' }>['reason']
// A remote engine may restart without a Core event. Recheck on next use, not on a timer.
const FEATURE_RECHECK_MS = 30_000
interface FeatureCheck {
  binding: Binding
  workspace: string
  readyAt?: number
  pending?: Promise<RuntimeAccessResult>
  invalidated?: boolean
}
export interface RuntimeGate {
  name: string
  binding: Binding
  workspace: string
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

function bindingFor(tab: TaskContextTab | null) {
  return tab?.kind === 'files' ? tab.target : tab?.kind === 'terminal' ? tab.runtimeTarget : undefined
}

function key({ spaceId, directoryId, revision }: Binding, feature?: Feature) {
  return JSON.stringify([spaceId, directoryId, revision, feature])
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
  const checks = shallowReactive(new Map<string, FeatureCheck>())
  const viewBindings = shallowReactive(new Map<string, string>())
  const runtimeReady = ref(true)
  const downloads = new Map<WorkspaceRuntimeTarget, Promise<WorkspaceRuntimeCacheResult>>()

  function workspaceKey(binding?: Binding) {
    if (!binding)
      return
    const space = spaces.value.find(item => item.id === binding.spaceId)
    if (!getActiveSpaceDirectories(space).some(dir => dir.id === binding.directoryId && dir.revision === binding.revision))
      return null
    const workspace = linuxWorkspaceOf(space)
    return workspace && linuxWorkspaceKey(workspace)
  }

  function setRuntimeReady(ready: boolean) {
    if (!ready) {
      gates.clear()
      checks.clear()
    }
    runtimeReady.value = ready
  }

  watchEffect(() => {
    const live = new Set<string>()
    const views = new Set<string>()
    for (const tab of tabs.value) {
      const binding = bindingFor(tab)
      if (binding)
        live.add(key(binding))
      if (tab.kind === 'view')
        views.add(tab.viewId)
    }
    for (const [id, gate] of gates) {
      if (!live.has(id) || workspaceKey(gate.binding) !== gate.workspace)
        gates.delete(id)
    }
    for (const [id, binding] of viewBindings) {
      if (views.has(id))
        live.add(binding)
      else
        viewBindings.delete(id)
    }
    for (const [id, check] of checks) {
      if (!live.has(key(check.binding)) || workspaceKey(check.binding) !== check.workspace)
        checks.delete(id)
    }
  })
  onScopeDispose(() => {
    gates.clear()
    features.clear()
    checks.clear()
    viewBindings.clear()
  })

  function canLoadFiles(tab: Pick<TaskFilesContextTab, 'target'>) {
    const workspace = workspaceKey(tab.target)
    const gate = gates.get(key(tab.target))
    return workspace === undefined || (gate?.stage === 'ready' && workspace === gate.workspace)
  }

  function createGate({ spaceId, directoryId, revision }: Binding) {
    const workspace = linuxWorkspaceOf(spaces.value.find(space => space.id === spaceId))
    if (!workspace)
      return
    const name = 'alias' in workspace ? `SSH · ${workspace.name ?? workspace.alias}` : `WSL · ${workspace.distributionName}`
    return shallowReactive<RuntimeGate>({ binding: { spaceId, directoryId, revision }, name, workspace: linuxWorkspaceKey(workspace), stage: 'blocked' })
  }

  function gateFor(tab: TaskContextTab) {
    const target = bindingFor(tab)
    if (!target)
      return
    const id = key(target)
    const existing = gates.get(id)
    if (existing && workspaceKey(target) === existing.workspace) {
      if (existing.stage === 'blocked') {
        // Re-entering a tab is not consent to a previous installation prompt.
        existing.action = undefined
        existing.target = undefined
        void run(existing)
      }
      return existing
    }
    const gate = createGate(target)
    if (gate) {
      gates.set(id, gate)
      void run(gate)
    }
    return gate
  }

  function useBaseGate(active: () => TaskContextTab | null) {
    const current = shallowRef<RuntimeGate>()
    const binding = computed(() => bindingFor(active()))
    watch([() => active()?.id, () => binding.value && key(binding.value), () => workspaceKey(binding.value), runtimeReady], () => {
      const tab = active()
      current.value = tab ? gateFor(tab) : undefined
    }, { immediate: true, flush: 'sync' })
    return current
  }

  function useFeatureGate(target: () => Binding | undefined, mode: () => Feature | 'optional' | undefined, viewId?: () => string | undefined) {
    const current = shallowRef<RuntimeGate>()
    const binding = computed(target)
    const id = computed(() => binding.value && key(binding.value))
    watch([id, mode, () => viewId?.(), () => workspaceKey(binding.value), runtimeReady], ([bindingId, feature, view], _, cleanup) => {
      current.value = undefined
      if (view) {
        if (bindingId)
          viewBindings.set(view, bindingId)
        else
          viewBindings.delete(view)
      }
      if (!feature || !binding.value)
        return
      const gate = createGate(binding.value)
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

  function invalidate(workspace: string, directory?: Binding) {
    for (const [id, check] of checks) {
      if (check.workspace === workspace && (!directory || key(check.binding) === key(directory))) {
        check.invalidated = true
        checks.delete(id)
      }
    }
  }

  function inspect(gate: RuntimeGate, access: () => Promise<RuntimeAccessResult>) {
    // Only share inspection. Each surface owns its prompts, retries and installation intent.
    const id = key(gate.binding, gate.feature)
    let check = checks.get(id)
    if (check?.workspace !== gate.workspace) {
      check = { binding: gate.binding, workspace: gate.workspace }
      checks.set(id, check)
    }
    if (check.readyAt !== undefined) {
      gate.stage = 'ready'
      if (performance.now() - check.readyAt < FEATURE_RECHECK_MS)
        return null
    }
    check.pending ??= access().catch((): RuntimeAccessResult => ({ status: 'failed', reason: 'connection' }))
    return check
  }

  async function run(gate: RuntimeGate, local = false): Promise<void> {
    const owned = () => gates.get(key(gate.binding)) === gate || features.has(gate)
    const live = () => owned() && runtimeReady.value && workspaceKey(gate.binding) === gate.workspace
    if (!owned() || gate.stage !== 'blocked')
      return
    if (!live()) {
      gate.error = runtimeReady.value ? 'directory' : 'connection'
      return
    }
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
      const access = () => api.access({ ...gate.binding, ...(gate.feature && { feature: gate.feature }), ...(install && { install }) })
      if (install)
        gate.stage = 'prepare'
      const check = gate.feature && !install ? inspect(gate, access) : undefined
      if (check === null)
        return
      const result = await (check?.pending ?? access())
      const id = key(gate.binding, gate.feature)
      if (check?.invalidated) {
        if (live()) {
          gate.stage = 'blocked'
          await run(gate)
        }
        return
      }
      const current = check ? checks.get(id) === check : live()
      if (check?.pending && !current)
        return
      if (check && current) {
        check.pending = undefined
        if (result.status === 'ready')
          check.readyAt = performance.now()
        else
          checks.delete(id)
      }
      // Installation can finish after its prompt closes. Its effect belongs to the target.
      if ((install && result.status === 'ready') || (current && (result.status === 'install' || result.status === 'repair'))) {
        invalidate(gate.workspace)
      }
      else if (current && result.status === 'failed') {
        if (result.reason === 'directory')
          invalidate(gate.workspace, gate.binding)
        else if (['connection', 'disabled', 'identity', 'runtime'].includes(result.reason))
          invalidate(gate.workspace)
      }
      if (!live())
        return
      if (install && gate.feature && result.status === 'ready')
        checks.set(id, { binding: gate.binding, workspace: gate.workspace, readyAt: performance.now() })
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
        invalidate(gate.workspace)
        gate.stage = 'blocked'
        gate.error = 'connection'
      }
    }
  }

  return { gateFor, useBaseGate, useFeatureGate, canLoadFiles, runtimeReady: computed(() => runtimeReady.value), setRuntimeReady, run }
}
