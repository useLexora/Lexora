import type { ExtensionApi, ExtensionStatus, ExtensionWorkbenchEvent, ExtensionWorkbenchResult } from '@buddy-shared/extensions/extensionApi'
import type { Ref } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ExtensionUiContributions, ExtensionViews } from '@/modules/extensions'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { ViewRendererRegistry } from '@/workbench/browser/ViewRendererRegistry'
import type { ViewLocation, WorkbenchContextTarget } from '@/workbench/common/workbench'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import type { WorkbenchPersistence } from '@/workbench/services/WorkbenchPersistence'
import { extensionCommandNamespace } from '@buddy-shared/extensions/extensionCommands'
import { extensionDocumentInfoSchema } from '@buddy-shared/extensions/extensionDocumentInfo'
import { extensionFileOpeningProviders } from '@buddy-shared/extensions/extensionFileOpening'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { qualifyWorkbenchCommand } from '@buddy-shared/workbench/workbenchCommand'
import { matchesWorkbenchContext } from '@buddy-shared/workbench/workbenchContext'
import { parseWorkbenchUiSelection, workbenchUiSelectionKey, workbenchUiTargetCatalog } from '@buddy-shared/workbench/workbenchUi'
import { nextTick, onScopeDispose, watch } from 'vue'
import { DesktopExtensionView } from '@/modules/extensions/ui'
import { resolveExtensionDirectory } from './extensionDirectory'

export function useExtensionContributions(options: { resources?: () => TaskResourcePanel, language?: Readonly<Ref<BuddyLocale>>, controller: WorkbenchController, renderers: ViewRendererRegistry, persistence: WorkbenchPersistence, installed: Readonly<Ref<ExtensionStatus[]>>, api: ExtensionApi, views: ExtensionViews, ui: ExtensionUiContributions, ready: () => boolean, receiveReference?: (event: Extract<ExtensionWorkbenchEvent, { kind: 'reference' | 'reference-capture' | 'reference-commit' | 'reference-release' }>, signal: AbortSignal) => Promise<boolean | Exclude<ExtensionWorkbenchResult, string>> }) {
  const { controller, renderers, persistence, installed, api, views, ui } = options
  onScopeDispose(renderers.register('extensions.view', DesktopExtensionView))
  const owners = new Map<string, { revision: string, dispose: () => void }>()
  watch(installed, (items) => {
    const enabled = items.filter(item => item.enabled && item.compatible && !['failed', 'blocked'].includes(item.state))
    for (const [id, owner] of owners) {
      if (!enabled.some(item => item.manifest.id === id && item.revision === owner.revision)) {
        owner.dispose()
        owners.delete(id)
      }
    }
    for (const item of enabled) {
      const { id } = item.manifest
      if (owners.has(id))
        continue
      const dispose = controller.registry.register(`extension:${id}`, (scope) => {
        for (const view of item.manifest.contributes.views.filter(view => view.location === 'context')) {
          const locations: [ViewLocation, ...ViewLocation[]] = ['context', ...new Set(item.manifest.contributes.placements.flatMap(placement => placement.kind === 'view' && placement.view === view.id ? ['mount' as const] : []))]
          scope.view({ id: view.id, label: view.title, renderer: 'extensions.view', multiple: true, locations, when: view.when, supports: resource => resource.scheme === 'extension' && resource.data.extensionId === id && resource.data.viewType === view.id })
        }
        for (const provider of extensionFileOpeningProviders(item.manifest, true))
          scope.fileOpener(provider)
        for (const launcher of item.manifest.contributes.launchers) {
          const view = item.manifest.contributes.views.find(view => view.id === launcher.view)
          if (!view)
            continue
          const label = () => item.manifest.localizations?.[options.language?.value ?? 'zh-CN']?.launcherTitles?.[launcher.id] ?? launcher.title
          const bound = !!launcher.target && (!!item.manifest.permissions.programs?.length || item.manifest.permissions.data.some(source => source === 'repository.changes' || source === 'repository.history'))
          const directory = (target?: WorkbenchContextTarget) => target && options.resources && resolveExtensionDirectory(options.resources(), target)
          scope.launcher({
            id: launcher.id,
            target: launcher.target === 'resource.menu' ? undefined : launcher.target,
            label,
            icon: launcher.icon ?? (item.iconUrl ? { url: item.iconUrl } : 'extension'),
            when: values => matchesWorkbenchContext(view.when, values),
            command: launcher.id,
          })
          scope.command({
            id: launcher.id,
            label,
            hidden: true,
            enabled: context => options.ready() && matchesWorkbenchContext(view.when, context.values) && (!bound || !!directory(context.contextTarget)),
            execute: async ({ contextTarget }) => {
              try {
                const fileTabId = launcher.target === 'files.sidebar' ? contextTarget?.fileTabId : undefined
                if (launcher.target === 'files.sidebar' && !fileTabId)
                  return
                if (fileTabId && Object.values(controller.layout.views).some(view => view.state.contextTabId === fileTabId && view.state.sidebar === launcher.id))
                  return
                const root = bound ? directory(contextTarget) : undefined
                if (bound && !root)
                  return
                const prepared = await api.prepareFileOpening({ providerId: launcher.id, location: 'standalone', source: null })
                if (scope.signal.aborted || !options.ready() || !matchesWorkbenchContext(view.when, controller.contextKeys.snapshot()))
                  return
                const resourceId = root
                  ? JSON.stringify([launcher.id, root.target, fileTabId ?? contextTarget?.groupId])
                  : `${prepared.extensionId}:${prepared.viewType}:${crypto.randomUUID()}`
                const title = root && !fileTabId ? `${label()} · ${root.name}` : label()
                const viewId = await controller.open({
                  scheme: 'extension',
                  id: resourceId,
                  data: { ...prepared, ...(root ? { directory: root.target, launcherId: launcher.id } : {}) },
                }, title, {
                  contextTarget,
                  signal: scope.signal,
                  viewType: prepared.viewType,
                  duplicate: !root,
                  focus: !fileTabId,
                  state: { version: view.stateVersion, value: {}, ...(fileTabId ? { contextTabId: fileTabId, sidebar: launcher.id } : {}) },
                })
                if (viewId)
                  await persistence.flush()
              }
              catch (error) {
                if (!scope.signal.aborted)
                  throw error
              }
            },
          })
        }
        for (const placement of item.manifest.contributes.placements) {
          if (placement.kind === 'view')
            scope.placement({ id: placement.id, viewType: placement.view, location: 'mount', target: placement.target, presentation: placement.presentation, interaction: placement.interaction, when: placement.when })
        }
        for (const command of item.manifest.contributes.commands.filter(command => !command.hidden)) {
          scope.command({ id: command.id, label: command.title, slash: command.slash ? { ...command.slash, name: qualifyWorkbenchCommand(extensionCommandNamespace(id), command.slash.name), origin: { id, name: item.manifest.name, author: item.manifest.author, version: item.manifest.version, source: item.source?.artifact } } : undefined, enabled: () => matchesWorkbenchContext(command.when, controller.contextKeys.snapshot()), execute: async ({ view, pane, source, arguments: argumentsText }) => {
            if (source === 'slash')
              return api.executeSlash(id, command.id, argumentsText ?? '', pane?.id)
            const parsed = view && ['file', 'file-preview'].includes(view.resource.scheme) ? spaceFileTargetSchema.safeParse(view.resource.data) : null
            await api.execute(id, command.id, parsed?.success ? parsed.data : null)
          } })
        }
      })
      owners.set(id, { revision: item.revision, dispose })
    }
    reconcilePlacements()
  }, { immediate: true, flush: 'sync' })
  function reconcilePlacements() {
    if (!options.ready())
      return
    const removed = Object.values(controller.layout.views).filter(({ resource }) => resource.scheme === 'extension'
      && typeof resource.data.launcherId === 'string' && !controller.registry.launchers.has(resource.data.launcherId))
    if (removed.length)
      void controller.closeMany(removed.map(view => view.id))
    for (const view of Object.values(controller.layout.views)) {
      if (view.resource.scheme !== 'extension' || typeof view.resource.data.placementId !== 'string')
        continue
      const plugin = installed.value.find(item => item.manifest.id === view.resource.data.extensionId && item.enabled && item.compatible)
      const placement = plugin?.manifest.contributes.placements.find(placement => placement.id === view.resource.data.placementId && placement.kind === 'view')
      const descriptor = plugin?.manifest.contributes.views.find(descriptor => descriptor.id === placement?.view)
      if (!descriptor || placement?.kind !== 'view')
        continue
      const mountInstanceId = placement.target === 'workbench.pane' ? view.mountInstanceId ?? controller.layout.activePane : undefined
      const info = extensionDocumentInfoSchema.safeParse(view.state.documentInfo)
      const title = info.success ? info.data.title : descriptor.title
      if (view.type !== descriptor.id || view.location !== 'mount' || view.placement !== placement.id || view.title !== title || view.mountInstanceId !== mountInstanceId) {
        controller.rebindAuxiliary(view.id, { type: descriptor.id, placement: placement.id, title, location: 'mount', mountInstanceId, resource: { ...view.resource, data: { ...view.resource.data, viewType: descriptor.id } } })
      }
    }
  }
  type RequestEvent = Exclude<ExtensionWorkbenchEvent, { kind: 'cancel' }>
  const requests = new Map<string, { event: RequestEvent, abort: AbortController, started: boolean }>()
  function drain() {
    if (!options.ready())
      return
    for (const request of requests.values()) {
      const { event, abort } = request
      if (event.kind === 'open' || event.kind === 'placement' || (event.kind === 'interaction' && event.title !== null) || event.kind === 'message') {
        const plugin = installed.value.find(item => item.manifest.id === event.extensionId)
        const current = plugin?.enabled && plugin.compatible && plugin.generation === event.generation
        if (!current) {
          if (request.started)
            abort.abort()
          continue
        }
      }
      if (!request.started) {
        request.started = true
        void handle(event, abort.signal)
      }
    }
  }
  onScopeDispose(api.onWorkbench((event) => {
    if (event.kind === 'cancel') {
      requests.get(event.requestId)?.abort.abort()
      requests.delete(event.requestId)
      return
    }
    if (requests.size >= 64) {
      api.replyWorkbench(event.requestId, null)
      return
    }
    requests.set(event.requestId, { event, abort: new AbortController(), started: false })
    drain()
  }))
  watch([options.ready, installed], () => {
    reconcilePlacements()
    drain()
  }, { flush: 'sync' })
  async function handle(event: RequestEvent, signal: AbortSignal) {
    let result: ExtensionWorkbenchResult = null
    try {
      if (signal.aborted)
        return
      if (event.kind === 'clear-data') {
        const ids = Object.values(controller.layout.views).filter(view => view.resource.scheme === 'extension' && view.resource.data.extensionId === event.extensionId).map(view => view.id)
        if (!(await controller.closeMany(ids, signal)).committed || signal.aborted)
          return
        const configuration = { ...controller.configuration.snapshot() }
        for (const target of workbenchUiTargetCatalog) {
          const key = workbenchUiSelectionKey(target)
          const previous = parseWorkbenchUiSelection(configuration[key], target.selection === 'multiple')
          if (!previous?.some(id => id.startsWith(`${event.extensionId}.`)))
            continue
          const remaining = previous.filter(id => !id.startsWith(`${event.extensionId}.`))
          if (remaining.length)
            configuration[key] = target.selection === 'multiple' ? JSON.stringify(remaining) : remaining[0]!
          else delete configuration[key]
        }
        controller.configuration.restore(configuration)
        await persistence.checkpoint()
        result = event.requestId
      }
      else if (event.kind === 'reference' || event.kind === 'reference-capture' || event.kind === 'reference-commit' || event.kind === 'reference-release') {
        const received = await options.receiveReference?.(event, signal)
        result = typeof received === 'object' ? received : received ? event.viewId : null
      }
      else if (event.kind === 'interaction') {
        if (event.title === null) {
          controller.removeInteraction(event.interactionId)
        }
        else {
          controller.interactions.add({ id: event.interactionId, title: event.title }, () => {
            controller.removeInteraction(event.interactionId)
            void api.endInteraction(event.interactionId).catch(() => {})
          })
        }
        result = event.interactionId
      }
      else if (event.kind === 'message') {
        views.broadcast(event.extensionId, event.generation, event.message)
      }
      else if (event.kind === 'settings-header-actions') {
        if (views.setSettingsHeaderActions(event.viewId, event.generation, event.token, event.actions))
          result = event.viewId
      }
      else if (event.kind === 'document-info') {
        const surface = views.surfaces.get(event.viewId)
        const session = surface?.session
        if (!surface || session?.generation !== event.generation || session.token !== event.token)
          return
        surface.documentInfo = event.info
        const view = controller.layout.views[event.viewId]
        if (view) {
          if (view.resource.scheme !== 'extension')
            return
          controller.updateView(view.id, { title: event.info.title, state: { ...view.state, documentInfo: event.info } })
          await persistence.flush()
        }
        if (signal.aborted || surface.session !== session)
          return
        result = event.viewId
      }
      else if (event.kind === 'regions') {
        if (views.setRegions(event.viewId, event.generation, event.token, event.regions))
          result = event.viewId
      }
      else if (event.kind === 'control') {
        if (views.proposeControl(event.viewId, event.generation, event.token, event.proposal))
          result = event.viewId
      }
      else if (event.kind === 'activity') {
        if (views.setActive(event.viewId, event.generation, event.token, event.active)) {
          await nextTick()
          result = event.viewId
        }
      }
      else if (event.kind === 'placement') {
        const plugin = installed.value.find(item => item.manifest.id === event.extensionId && item.enabled && item.compatible)
        const placement = plugin?.manifest.contributes.placements.find(placement => placement.id === event.placementId)
        const descriptor = plugin?.manifest.contributes.views.find(view => view.id === placement?.view)
        if ((placement?.kind === 'slot' || placement?.kind === 'control') && !event.instanceId && !event.interactionId) {
          const updated = ui.setEnabled(event.extensionId, event.generation, placement.id, event.visible)
          if (updated) {
            if (updated.changed && event.visible && placement.kind === 'control')
              views.retryControl(placement.id)
            await nextTick()
            result = event.requestId
          }
          return
        }
        if (placement?.kind !== 'view' || !descriptor)
          return
        const instanceId = placement.target === 'workbench.pane' ? event.instanceId ?? controller.layout.activePane : undefined
        if (instanceId && !controller.pane(instanceId))
          return
        const existing = Object.values(controller.layout.views).find(view => view.resource.scheme === 'extension' && view.resource.data.extensionId === event.extensionId && view.resource.data.placementId === placement.id && view.mountInstanceId === instanceId && view.interactionId === event.interactionId)
        if (event.visible) {
          result = await controller.open({ scheme: 'extension', id: placement.id, data: { extensionId: event.extensionId, viewType: placement.view, resource: null, placementId: placement.id } }, descriptor.title, { signal, placement: placement.id, mountInstanceId: instanceId, interactionId: event.interactionId, viewType: placement.view, location: 'mount', focus: false, state: { version: descriptor.stateVersion, value: {} } })
        }
        else if (existing && (await controller.close(existing.id, signal)).committed) {
          result = existing.id
        }
        await persistence.flush()
      }
      else if (event.kind === 'open') {
        const descriptor = installed.value.find(item => item.manifest.id === event.extensionId)?.manifest.contributes.views.find(view => view.id === event.viewType)
        if (!descriptor)
          return
        result = await controller.open({ scheme: 'extension', id: `${event.extensionId}:${event.viewType}:${event.resource?.id ?? crypto.randomUUID()}`, data: { extensionId: event.extensionId, viewType: event.viewType, resource: event.resource } }, event.resource?.name ?? descriptor.title, { signal, viewType: event.viewType, duplicate: true, state: { version: event.stateVersion, value: event.state } })
        if (result)
          await persistence.flush()
      }
      else {
        const view = controller.layout.views[event.viewId]
        const session = views.surfaces.get(event.viewId)?.session
        if (!view || view.resource.scheme !== 'extension' || session?.generation !== event.generation || session.token !== event.token)
          return
        if (event.kind === 'presentation') {
          const placement = view.placement ? controller.registry.placements.get(view.placement) : null
          if (!placement || placement.viewType !== view.type)
            return
          if (event.presentation.target === 'workbench.pane' && !view.mountInstanceId)
            return
          controller.updateView(view.id, { presentation: { ...view.presentation, ...event.presentation } })
        }
        else {
          controller.updateView(view.id, { state: { ...view.state, version: event.stateVersion, value: event.state } })
        }
        await persistence.flush()
        result = view.id
      }
    }
    catch {
      result = null
    }
    finally {
      requests.delete(event.requestId)
      if (!signal.aborted)
        api.replyWorkbench(event.requestId, result)
    }
  }
  onScopeDispose(() => {
    for (const { event, abort } of requests.values()) {
      abort.abort()
      api.replyWorkbench(event.requestId, null)
    }
    requests.clear()
    for (const owner of owners.values()) owner.dispose()
    owners.clear()
  })
}
