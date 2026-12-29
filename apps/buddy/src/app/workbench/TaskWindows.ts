import type { DraftResource, TaskWorkspaceResource } from './taskResource'
import type { TaskWindowSource } from '@/modules/tasks'
import type { ContentDragDestination } from '@/platform/desktop/contentWindowDrop'
import type { ContentWindow, contentWindows } from '@/platform/desktop/contentWindows'
import type { ResourceRef, WorkbenchLayout } from '@/workbench/common/workbench'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { nextTick, shallowRef } from 'vue'
import { panes, resourceKey, taskWindowRecord, taskWindowRecords } from '@/workbench/common/workbench'
import { parseTaskResource } from './taskResource'

type DetachDestination = Pick<ContentDragDestination, 'placement' | 'dropInOpener'>
type WindowHost = Pick<typeof contentWindows, 'windows' | 'open' | 'focus' | 'close' | 'setTitle' | 'onClosing' | 'onCloseRequest'>

export class TaskWindows {
  readonly #windows = shallowRef<WorkbenchLayout['windows']>()
  readonly #opening = new Map<string, Promise<boolean>>()
  readonly #requests = new Map<string, AbortController>()
  readonly #cleanup: (() => void)[]
  #disposed = false

  constructor(
    readonly controller: WorkbenchController,
    readonly host: WindowHost,
    readonly resolve: (resource: TaskWorkspaceResource) => TaskWorkspaceResource,
    readonly title: (resource: ResourceRef) => string,
  ) {
    this.#windows.value = controller.layout.windows
    this.#cleanup = [
      host.onCloseRequest(entry => entry.kind === 'task' ? this.#requestClose(entry) : undefined),
      host.onClosing((entry) => {
        if (entry.kind === 'task') {
          this.#requests.get(entry.id)?.abort()
          this.#recover(entry.id)
        }
      }),
      controller.onDidChangeLayout(({ snapshot, kind }) => {
        const previous = this.#windows.value
        this.#windows.value = snapshot.windows
        for (const entry of host.windows.value) {
          if (entry.kind !== 'task')
            continue
          const tree = snapshot.windows?.[entry.id]
          const old = previous?.[entry.id]
          if (old && !tree && !this.#requests.has(entry.id))
            this.#closeEmpty(entry)
          const request = this.#requests.get(entry.id)
          if (request && old?.root !== tree?.root && kind !== 'closed')
            request.abort()
          const viewId = this.viewId(entry.id)
          if (viewId)
            host.setTitle(entry.id, snapshot.views[viewId]!.title)
        }
      }).dispose,
    ]
  }

  windowId(id: string): string | null {
    const pane = this.controller.navigation.find(id)?.paneId
    return Object.entries(this.#windows.value ?? {}).find(([, window]) => panes(window.root).some(node => node.view === id || node.id === pane))?.[0] ?? null
  }

  entry(id: string): ContentWindow | null {
    const windowId = this.windowId(id)
    return this.host.windows.value.find(entry => entry.id === windowId && entry.kind === 'task') ?? null
  }

  viewId(windowId: string): string | null {
    const pane = this.controller.windowActivePane(windowId)
    return pane ? this.controller.pane(pane)?.view ?? null : null
  }

  resourceView(resource: ResourceRef): string | null {
    const parsed = parseTaskResource(resource)
    if (!parsed)
      return null
    const key = resourceKey(this.resolve(parsed))
    return Object.values(this.controller.layout.views).find(view => resourceKey(view.resource) === key)?.id ?? null
  }

  focus(id: string): boolean {
    const entry = this.entry(id)
    if (!entry)
      return false
    this.controller.focus(id)
    this.host.focus(entry.id)
    return true
  }

  returnView(id: string): boolean {
    if (!this.entry(id) || !this.controller.restorePane(id))
      return false
    this.host.focus('main')
    return true
  }

  detachView(id: string, destination?: DetachDestination): Promise<boolean> { return this.#detach({ viewId: id }, destination) }
  detachResource(resource: ResourceRef, destination?: DetachDestination): Promise<boolean> { return this.#detach({ resource }, destination) }

  async openDraft(resource: DraftResource, initialize: () => Promise<unknown>): Promise<'opened' | 'windowFailed' | 'initializationFailed' | 'closed'> {
    try {
      if (!await this.detachResource(resource))
        return 'windowFailed'
    }
    catch {
      return 'windowFailed'
    }
    try {
      await initialize()
      return 'opened'
    }
    catch {
      return this.resourceView(resource) ? 'initializationFailed' : 'closed'
    }
  }

  async restore(onError: (error: unknown) => void): Promise<void> {
    for (const windowId of Object.keys(this.controller.layout.windows ?? {})) {
      if (this.#disposed)
        return
      const id = this.viewId(windowId)
      if (!id)
        continue
      try {
        const entry = await this.host.open('task', this.controller.layout.views[id]!.title, windowId)
        if (this.#disposed || !this.controller.windowRoot(windowId))
          this.host.close(entry.id)
        else if (entry.window.closed)
          this.#recover(windowId)
      }
      catch (error) {
        onError(error)
        if (!this.#disposed)
          this.#recover(windowId)
      }
    }
    // Older snapshots keep detached views in the main recovery tree.
    const legacy = taskWindowRecords(this.controller.layout)
    for (const [id, value] of Object.entries(legacy)) {
      if (this.#disposed)
        return
      const saved = taskWindowRecord(value)
      if (!saved || !this.controller.layout.views[id])
        continue
      try {
        await this.#detach({ viewId: id }, undefined, saved)
      }
      catch (error) { onError(error) }
    }
    if (!this.#disposed)
      this.controller.removeAuxiliary('taskWindows')
  }

  #recover(windowId: string): void {
    const root = this.controller.windowRoot(windowId)
    if (root) {
      for (const pane of panes(root)) {
        if (pane.view)
          this.controller.restorePane(pane.view)
      }
    }
  }

  #detach(source: TaskWindowSource, destination?: DetachDestination, saved?: NonNullable<ReturnType<typeof taskWindowRecord>>): Promise<boolean> {
    const id = 'viewId' in source ? source.viewId : this.resourceView(source.resource)
    const resource = id ? this.controller.layout.views[id]?.resource : 'resource' in source ? source.resource : null
    const parsed = resource && parseTaskResource(resource)
    if (!parsed || this.#disposed)
      return Promise.resolve(false)
    const current = id && this.windowId(id)
    if (id && current && ('resource' in source || panes(this.controller.windowRoot(current)!).length === 1))
      return Promise.resolve(this.focus(id))
    const key = resourceKey(parsed)
    const pending = this.#opening.get(key)
    if (pending)
      return pending
    const sourcePane = id ? this.controller.owner(id)?.id : undefined
    const opening = this.host.open('task', id ? this.controller.layout.views[id]!.title : this.title(parsed), saved?.windowId, destination?.placement, destination?.dropInOpener ? { dropInOpener: destination.dropInOpener } : undefined).then((entry) => {
      const view = id ? this.controller.layout.views[id] : undefined
      const concurrent = !id && this.resourceView(parsed)
      if (concurrent) {
        this.host.close(entry.id)
        return !this.#disposed && this.focus(concurrent)
      }
      if (!this.#disposed && !entry.window.closed && this.host.windows.value.includes(entry)
        && (!id || (view && this.controller.owner(id)?.id === sourcePane))) {
        const selected = this.controller.detachToWindow(entry.id, view?.resource ?? this.resolve(parsed), view?.title ?? this.title(parsed), saved)
        if (selected)
          return this.focus(selected)
      }
      this.host.close(entry.id)
      return false
    }).finally(() => this.#opening.delete(key))
    this.#opening.set(key, opening)
    return opening
  }

  async #requestClose(entry: ContentWindow): Promise<boolean> {
    const root = this.controller.windowRoot(entry.id)
    if (!root)
      return true
    const request = new AbortController()
    this.#requests.set(entry.id, request)
    let allow = false
    try {
      const result = await this.controller.closeMany(panes(root).flatMap(pane => pane.view ?? []), request.signal, entry.id)
      allow = result.committed && !this.controller.windowRoot(entry.id)
      return allow
    }
    finally {
      this.#requests.delete(entry.id)
      if (!allow && !this.controller.windowRoot(entry.id))
        this.#closeEmpty(entry)
    }
  }

  #closeEmpty(entry: ContentWindow): void {
    queueMicrotask(() => {
      void nextTick(() => {
        if (!this.controller.windowRoot(entry.id))
          this.host.close(entry.id)
      })
    })
  }

  dispose(): void {
    this.#disposed = true
    this.#cleanup.forEach(stop => stop())
    for (const request of this.#requests.values()) request.abort()
    for (const entry of this.host.windows.value) {
      if (entry.kind === 'task')
        this.host.close(entry.id)
    }
  }
}
