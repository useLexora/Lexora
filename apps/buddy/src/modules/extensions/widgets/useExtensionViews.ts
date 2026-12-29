import type { ExtensionApi, ExtensionStatus, ExtensionViewInput, ExtensionViewSession } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionDocumentInfo } from '@buddy-shared/extensions/extensionDocumentInfo'
import type { ExtensionReferenceReveal } from '@buddy-shared/extensions/extensionReferences'
import type { ExtensionSettingsHeaderAction } from '@buddy-shared/extensions/extensionSettingsHeaderActions'
import type { ClosePreparation } from '@buddy-shared/lifecycle/closePreparation'
import type { WorkbenchContextValues } from '@buddy-shared/workbench/workbenchContext'
import type { WorkbenchHitRegion } from '@buddy-shared/workbench/workbenchInteraction'
import type { JsonValue } from '@buddy-shared/workbench/workbenchState'
import type { ControlProposal, ControlSnapshot, WorkbenchMountTarget } from '@buddy-shared/workbench/workbenchUi'
import type { Ref } from 'vue'
import type { ExtensionPreview } from './extensionWorkspace'
import type { SemanticAnchor } from '@/shared/ui/contributions/workbenchUiContext'
import { extensionSettingsHeaderActionsSchema } from '@buddy-shared/extensions/extensionSettingsHeaderActions'
import { matchesWorkbenchContext } from '@buddy-shared/workbench/workbenchContext'
import { onScopeDispose, shallowReactive, watch } from 'vue'
import { extensionErrorCode } from '../state/useExtensionState'

type ReferenceReveal = (session: ExtensionViewSession, input: ExtensionReferenceReveal, signal: AbortSignal) => Promise<boolean>

export interface ExtensionControlBinding {
  snapshot: () => ControlSnapshot
  dismiss: () => void
  propose: (proposal: ControlProposal) => boolean
}
export interface ExtensionSurface {
  preview?: ExtensionPreview
  documentInfo?: ExtensionDocumentInfo
  pendingWrites?: Map<string | symbol, (() => void) | null>
  settingsHeaderActions?: readonly ExtensionSettingsHeaderAction[]
  settingsHeaderActionsEnabled?: boolean
  input: ExtensionViewInput
  element: HTMLElement
  visible: boolean
  active: boolean
  eligible: boolean
  session: ExtensionViewSession | null
  opening: boolean
  ready: boolean
  anchor: SemanticAnchor | null
  mount: { target: WorkbenchMountTarget, element: HTMLElement, instanceId?: string } | null
  control: ExtensionControlBinding | null
  error: string
  regions: readonly WorkbenchHitRegion[]
  interactionMode: 'regions' | 'exclusive' | null
}
interface SurfaceLifecycle {
  revision: string | null
  generation: string | null
  request: number
}
interface ControlFailure {
  extensionId: string
  revision: string | null
  generation: string | null
  error: string
}

function identity(input: ExtensionViewInput): string {
  return JSON.stringify([input.extensionId, input.viewType, input.placementId, input.interactionId, input.resource, input.directory])
}

export function useExtensionViews(api: ExtensionApi, installed: Readonly<Ref<ExtensionStatus[]>>, context: Readonly<Ref<WorkbenchContextValues>>) {
  const surfaces = shallowReactive(new Map<string, ExtensionSurface>())
  const lifecycles = new WeakMap<ExtensionSurface, SurfaceLifecycle>()
  const controlFailures = new Map<string, ControlFailure>()
  const messageListeners = new Set<(extensionId: string, generation: string, message: JsonValue) => void>()
  let settingsHeaderAction: ((session: ExtensionViewSession, id: string) => void) | undefined
  let referenceReveal: ReferenceReveal | undefined
  let closeRequest: ((session: ExtensionViewSession, signal?: AbortSignal) => Promise<boolean>) | undefined
  let layout = () => {}
  const close = (session: ExtensionViewSession) => void api.closeView(session.id, session.generation, session.token).catch(() => {})
  function reset(surface: ExtensionSurface) {
    lifecycles.get(surface)!.request++
    if (surface.session)
      close(surface.session)
    surface.session = null
    surface.opening = false
    surface.ready = false
    surface.active = true
    surface.error = ''
    delete surface.documentInfo
    delete surface.pendingWrites
    surface.settingsHeaderActions = []
    surface.regions = []
  }
  async function open(surface: ExtensionSurface) {
    const lifecycle = lifecycles.get(surface)!
    const request = ++lifecycle.request
    const input = surface.input
    const current = () => surfaces.get(input.viewId) === surface && lifecycle.request === request
    surface.opening = true
    surface.ready = false
    surface.error = ''
    try {
      const session = await api.openView(input)
      if (!current()) {
        close(session)
        return
      }
      const status = installed.value.find(item => item.manifest.id === input.extensionId)
      if (!status?.enabled || !status.compatible || status.revision !== lifecycle.revision || (status.generation && status.generation !== session.generation)) {
        close(session)
        return
      }
      lifecycle.generation = session.generation
      surface.session = session
    }
    catch (error) {
      if (current())
        fail(surface, extensionErrorCode(error))
    }
    finally {
      if (current())
        surface.opening = false
    }
  }
  function reconcile() {
    for (const [id, failure] of controlFailures) {
      const status = installed.value.find(item => item.manifest.id === failure.extensionId)
      if (!status || status.revision !== failure.revision || (status.generation && failure.generation && status.generation !== failure.generation))
        controlFailures.delete(id)
      else if (status.generation)
        failure.generation = status.generation
    }
    for (const surface of surfaces.values()) {
      const status = installed.value.find(item => item.manifest.id === surface.input.extensionId)
      const lifecycle = lifecycles.get(surface)!
      const manifest = status?.manifest
      const view = manifest?.contributes.views.find(view => view.id === surface.input.viewType)
      const placement = manifest?.contributes.placements.find(placement => placement.id === surface.input.placementId)
      surface.interactionMode = placement?.kind === 'view' ? placement.interaction ?? null : null
      surface.eligible = matchesWorkbenchContext(view?.when, context.value) && matchesWorkbenchContext(placement?.when, context.value)
      if (!status?.enabled || !status.compatible || ['failed', 'blocked'].includes(status.state)) {
        reset(surface)
        lifecycle.revision = null
        lifecycle.generation = null
        surface.error = status?.error ?? 'EXTENSION_VIEW_UNAVAILABLE'
        continue
      }
      if (lifecycle.revision !== status.revision || (lifecycle.generation && lifecycle.generation !== status.generation))
        reset(surface)
      lifecycle.revision = status.revision
      lifecycle.generation = status.generation
      const failure = surface.control && surface.input.placementId ? controlFailures.get(surface.input.placementId) : null
      if (failure) {
        reset(surface)
        surface.error = failure.error
        continue
      }
      if (surface.control && surface.input.placementId && surface.error)
        reset(surface)
      if (surface.eligible && !surface.session && !surface.opening && !surface.error)
        void open(surface)
    }
  }
  watch([installed, context], () => {
    reconcile()
    layout()
  }, { flush: 'sync' })
  function show(input: ExtensionViewInput, element: HTMLElement, visible: boolean, binding?: { anchor?: SemanticAnchor, control?: ExtensionControlBinding, mount?: ExtensionSurface['mount'], settingsHeaderActions?: boolean }) {
    const previous = surfaces.get(input.viewId)
    if (previous) {
      if (identity(previous.input) !== identity(input))
        reset(previous)
      previous.input = input
      previous.element = element
      previous.visible = visible
      previous.mount = binding?.mount ?? null
      previous.anchor = binding?.anchor ?? null
      previous.control = binding?.control ?? null
      previous.settingsHeaderActionsEnabled = binding?.settingsHeaderActions ?? false
      if (!previous.settingsHeaderActionsEnabled)
        previous.settingsHeaderActions = []
    }
    else {
      const surface = shallowReactive<ExtensionSurface>({ input, element, visible, settingsHeaderActionsEnabled: binding?.settingsHeaderActions ?? false, settingsHeaderActions: [], active: true, eligible: true, session: null, opening: false, ready: false, mount: binding?.mount ?? null, anchor: binding?.anchor ?? null, control: binding?.control ?? null, error: '', regions: [], interactionMode: null })
      lifecycles.set(surface, { revision: null, generation: null, request: 0 })
      surfaces.set(input.viewId, surface)
    }
    reconcile()
    layout()
  }
  function hide(id: string) {
    const surface = surfaces.get(id)
    if (surface)
      reset(surface)
    surfaces.delete(id)
    layout()
  }
  function fail(surface: ExtensionSurface, error: string) {
    if (surfaces.get(surface.input.viewId) !== surface)
      return
    const session = surface.session
    if (session && error === 'EXTENSION_VIEW_TIMEOUT')
      void api.viewRequest(session.id, session.generation, session.token, 'view.failed', { code: error }).catch(() => {})
    if (surface.control && surface.input.placementId) {
      const lifecycle = lifecycles.get(surface)!
      controlFailures.set(surface.input.placementId, { extensionId: surface.input.extensionId, revision: lifecycle.revision, generation: lifecycle.generation, error })
    }
    reset(surface)
    surface.error = error
    reconcile()
    layout()
  }
  function retryControl(placementId: string) {
    if (!controlFailures.delete(placementId))
      return
    reconcile()
    layout()
  }
  function proposeControl(id: string, generation: string, token: string, proposal: ControlProposal): boolean {
    const surface = surfaces.get(id)
    return !!surface?.ready && surface.active && surface.eligible && surface.visible && !surface.error && surface.session?.generation === generation && surface.session.token === token && !!surface.control?.propose(proposal)
  }
  function setActive(id: string, generation: string, token: string, active: boolean): boolean {
    const surface = surfaces.get(id)
    const placement = installed.value.find(item => item.manifest.id === surface?.input.extensionId)?.manifest.contributes.placements.find(item => item.id === surface?.input.placementId)
    if (!surface || surface.session?.generation !== generation || surface.session.token !== token || (placement?.kind !== 'slot' && placement?.kind !== 'control'))
      return false
    surface.active = active
    layout()
    return true
  }
  function setSettingsHeaderActions(id: string, generation: string, token: string, actions: readonly ExtensionSettingsHeaderAction[]): boolean {
    const surface = surfaces.get(id)
    if (!surface?.settingsHeaderActionsEnabled || !surface.visible || !surface.eligible || surface.error || surface.session?.generation !== generation || surface.session.token !== token)
      return false
    const parsed = extensionSettingsHeaderActionsSchema.safeParse(actions)
    if (!parsed.success)
      return false
    surface.settingsHeaderActions = parsed.data
    return true
  }
  function activateSettingsHeaderAction(id: string, generation: string, token: string, actionId: string): boolean {
    const surface = surfaces.get(id)
    if (!surface?.settingsHeaderActionsEnabled || !surface.ready || !surface.visible || !surface.eligible || surface.error || surface.session?.generation !== generation || surface.session.token !== token)
      return false
    const action = surface.settingsHeaderActions?.find(action => action.id === actionId)
    if (!action || action.disabled || !settingsHeaderAction)
      return false
    settingsHeaderAction(surface.session, action.id)
    return true
  }
  onScopeDispose(() => {
    for (const id of surfaces.keys()) hide(id)
    settingsHeaderAction = undefined
    messageListeners.clear()
    referenceReveal = undefined
    closeRequest = undefined
  })
  function setRegions(id: string, generation: string, token: string, regions: WorkbenchHitRegion[]): boolean {
    const surface = surfaces.get(id)
    if (!surface || surface.interactionMode !== 'regions' || surface.session?.generation !== generation || surface.session.token !== token)
      return false
    surface.regions = regions
    layout()
    return true
  }
  async function prepareClosePlan(id: string, signal?: AbortSignal): Promise<ClosePreparation | false> {
    if (signal?.aborted)
      return false
    const surface = surfaces.get(id)
    const session = surface?.session
    if (surface?.ready && !surface.error && session && !await closeRequest?.(session, signal))
      return false
    if (signal?.aborted || surfaces.get(id) !== surface || surface?.session !== session)
      return false
    const input = surface?.input
    const info = surface?.documentInfo
    const ready = surface?.ready
    const error = surface?.error
    return { validate: () => !signal?.aborted && surfaces.get(id) === surface && surface?.session === session
      && surface?.input === input && surface?.documentInfo === info && surface?.ready === ready && surface?.error === error }
  }
  async function prepareAllClose(signal?: AbortSignal): Promise<ClosePreparation | false> {
    const targets = [...surfaces.keys()]
    const abort = new AbortController()
    const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    try {
      const plans = await Promise.all(targets.map(async (id) => {
        const plan = await prepareClosePlan(id, lifetime)
        if (!plan)
          abort.abort()
        return plan
      }))
      if (lifetime.aborted || plans.some(plan => !plan))
        return false
      return { validate: () => !lifetime.aborted && surfaces.size === targets.length && plans.every(plan => plan && plan.validate()) }
    }
    catch {
      abort.abort()
      return false
    }
  }
  return {
    prepareClosePlan,
    prepareAllClose,
    onBeforeClose(listener: (session: ExtensionViewSession, signal?: AbortSignal) => Promise<boolean>) {
      closeRequest = listener
      return () => {
        if (closeRequest === listener)
          closeRequest = undefined
      }
    },
    async prepareClose(id: string, signal?: AbortSignal): Promise<boolean> {
      const plan = await prepareClosePlan(id, signal)
      return plan !== false && plan.validate()
    },
    onReferenceReveal(listener: ReferenceReveal) {
      referenceReveal = listener
      return () => {
        if (referenceReveal === listener)
          referenceReveal = undefined
      }
    },
    async revealReference(id: string, input: ExtensionReferenceReveal, signal: AbortSignal): Promise<boolean> {
      const surface = surfaces.get(id)
      const session = surface?.session
      if (signal.aborted || !surface?.ready || !surface.visible || !surface.eligible || surface.error || !session)
        return false
      return referenceReveal?.(session, input, signal) ?? false
    },
    setRegions,
    setSettingsHeaderActions,
    activateSettingsHeaderAction,
    onSettingsHeaderAction(listener: (session: ExtensionViewSession, id: string) => void) {
      settingsHeaderAction = listener
      return () => {
        if (settingsHeaderAction === listener)
          settingsHeaderAction = undefined
      }
    },
    onMessage: (listener: (extensionId: string, generation: string, message: JsonValue) => void) => {
      messageListeners.add(listener)
      return () => messageListeners.delete(listener)
    },
    broadcast: (extensionId: string, generation: string, message: JsonValue) => {
      for (const listener of messageListeners) listener(extensionId, generation, message)
    },
    surfaces,
    show,
    hide,
    fail,
    retryControl,
    proposeControl,
    setActive,
    layout: () => layout(),
    setLayout: (callback: () => void) => {
      layout = callback
    },
  }
}

export type ExtensionViews = ReturnType<typeof useExtensionViews>
