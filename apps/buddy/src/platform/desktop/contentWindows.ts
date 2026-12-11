import type { ContentWindowKind, ContentWindowOpenOptions, ContentWindowPlacement, DesktopWindowState, LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { Ref } from 'vue'
import { readonly, shallowReadonly, shallowRef } from 'vue'
import { prepareContentWindow } from './contentWindowDocument'
import { requireDesktopApi } from './desktopApi'

export interface ContentWindow {
  readonly id: string
  readonly kind: ContentWindowKind
  readonly nativeName: string
  readonly window: Window
  readonly root: HTMLElement
  readonly overlay: HTMLElement
  readonly title?: Readonly<Ref<string>>
}

interface PlacementStore {
  read: (id: string) => ContentWindowPlacement | undefined
  write: (id: string, bounds: ContentWindowPlacement | null) => void
}

type CloseRequest = (entry: ContentWindow) => boolean | Promise<boolean> | undefined

export class ContentWindows {
  readonly #windows = shallowRef<readonly ContentWindow[]>([])
  readonly windows = shallowReadonly(this.#windows)
  readonly #opening = new Map<string, Promise<ContentWindow>>()
  readonly #closing = new Set<(entry: ContentWindow) => void>()
  readonly #requests = new Set<CloseRequest>()
  readonly #pending = new Map<ContentWindow, Promise<boolean>>()
  readonly #cleanups = new Map<ContentWindow, () => void>()
  readonly #titles = new WeakMap<ContentWindow, Ref<string>>()
  readonly #stateListeners = new Map<string, Set<(state: DesktopWindowState) => void>>()
  #placement?: PlacementStore
  #onError?: (error: unknown) => void

  bindHost(api: LexoraDesktopApi['contentWindows'], store: PlacementStore, onError: (error: unknown) => void) {
    this.#placement = store
    this.#onError = onError
    const stop = api.onPlacement(({ name, bounds }) => {
      const entry = this.windows.value.find(entry => entry.nativeName === name)
      if (entry)
        store.write(entry.id, bounds)
    })
    const stopClose = api.onCloseRequested((name) => {
      const entry = this.windows.value.find(entry => entry.nativeName === name)
      if (entry)
        void this.requestClose(entry).catch(onError)
    })
    const stopState = api.onStateChanged?.(({ name, state }) => {
      const entry = this.windows.value.find(entry => entry.nativeName === name)
      if (!entry)
        return
      const listeners = this.#stateListeners.get(entry.id)
      if (listeners) {
        for (const listener of listeners)
          listener(state)
      }
    })
    return () => {
      stopState?.()
      stopClose()
      stop()
      if (this.#placement === store) {
        this.#placement = undefined
        this.#onError = undefined
      }
    }
  }

  onCloseRequest(listener: CloseRequest): () => void {
    this.#requests.add(listener)
    return () => {
      this.#requests.delete(listener)
    }
  }

  requestClose(entry: ContentWindow): Promise<boolean> {
    if (!this.#cleanups.has(entry))
      return Promise.resolve(false)
    const pending = this.#pending.get(entry)
    if (pending)
      return pending
    const request = Promise.resolve().then(async () => {
      for (const decide of this.#requests) {
        const result = decide(entry)
        if (result === undefined)
          continue
        if (!await result)
          return false
        await this.#releaseShell(entry)
        return true
      }
      return false
    }).finally(() => this.#pending.delete(entry))
    this.#pending.set(entry, request)
    return request
  }

  onClosing(listener: (entry: ContentWindow) => void): () => void {
    this.#closing.add(listener)
    return () => {
      this.#closing.delete(listener)
    }
  }

  open(
    kind: ContentWindowKind,
    title: string,
    id: string = crypto.randomUUID(),
    placement?: ContentWindowPlacement,
    options?: ContentWindowOpenOptions,
  ): Promise<ContentWindow> {
    const existing = this.#windows.value.find(entry => entry.id === id)
    if (existing && !existing.window.closed)
      return existing.kind === kind ? Promise.resolve(existing) : Promise.reject(new Error('CONTENT_WINDOW_ID_IN_USE'))
    const pending = this.#opening.get(id)
    if (pending) {
      return pending.then((entry) => {
        if (entry.kind !== kind)
          throw new Error('CONTENT_WINDOW_ID_IN_USE')
        return entry
      })
    }
    const opening = this.#create(kind, title, id, placement ?? this.#placement?.read(id), options).finally(() => this.#opening.delete(id))
    this.#opening.set(id, opening)
    return opening
  }

  async #create(
    kind: ContentWindowKind,
    title: string,
    id: string,
    placement?: ContentWindowPlacement,
    options?: ContentWindowOpenOptions,
  ): Promise<ContentWindow> {
    const name = await requireDesktopApi().contentWindows.reserve(kind, placement, options)
    const child = window.open('about:blank', name)
    if (!child || child.closed)
      throw new Error('CONTENT_WINDOW_UNAVAILABLE')
    try {
      const { root, overlay, dispose } = prepareContentWindow(child, kind, id, title)
      const titleRef = shallowRef(title)
      const entry: ContentWindow = { id, kind, nativeName: name, window: child, root, overlay, title: readonly(titleRef) }
      this.#titles.set(entry, titleRef)
      const closing = () => this.#release(entry, true)
      child.addEventListener('pagehide', closing, { once: true })
      this.#cleanups.set(entry, () => {
        child.removeEventListener('pagehide', closing)
        dispose()
      })
      this.#windows.value = [...this.#windows.value, entry]
      return entry
    }
    catch (error) {
      await requireDesktopApi().contentWindows.release(name)
      throw error
    }
  }

  close(id: string): void {
    const entry = this.#windows.value.find(item => item.id === id)
    if (entry)
      void this.#releaseShell(entry).catch(error => this.#onError?.(error))
  }

  async #releaseShell(entry: ContentWindow): Promise<void> {
    if (!this.#cleanups.has(entry))
      return
    this.#release(entry, false)
    if (!entry.window.closed)
      await requireDesktopApi().contentWindows.release(entry.nativeName)
  }

  #release(entry: ContentWindow, unexpected: boolean): void {
    const cleanup = this.#cleanups.get(entry)
    if (!cleanup)
      return
    this.#cleanups.delete(entry)
    this.#stateListeners.delete(entry.id)
    try {
      if (unexpected) {
        for (const listener of this.#closing)
          listener(entry)
      }
    }
    finally {
      this.#windows.value = this.#windows.value.filter(item => item !== entry)
      this.#placement?.write(entry.id, null)
      cleanup()
    }
  }

  focus(id: string): void {
    const name = id === 'main' ? 'main' : this.#windows.value.find(item => item.id === id)?.nativeName
    if (name)
      void requireDesktopApi().contentWindows.focus(name).catch(() => {})
  }

  getState(id: string): Promise<DesktopWindowState> {
    const entry = this.#windows.value.find(item => item.id === id)
    if (!entry)
      return Promise.resolve({ isMaximized: false })
    return requireDesktopApi().contentWindows.getState(entry.nativeName)
  }

  minimize(id: string): Promise<void> {
    const entry = this.#windows.value.find(item => item.id === id)
    if (!entry)
      return Promise.resolve()
    return requireDesktopApi().contentWindows.minimize(entry.nativeName)
  }

  toggleMaximize(id: string): Promise<DesktopWindowState> {
    const entry = this.#windows.value.find(item => item.id === id)
    if (!entry)
      return Promise.resolve({ isMaximized: false })
    return requireDesktopApi().contentWindows.toggleMaximize(entry.nativeName)
  }

  onStateChanged(id: string, listener: (state: DesktopWindowState) => void): () => void {
    let listeners = this.#stateListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.#stateListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.#stateListeners.get(id)
      current?.delete(listener)
      if (current && !current.size)
        this.#stateListeners.delete(id)
    }
  }

  setTitle(id: string, title: string): void {
    const entry = this.#windows.value.find(item => item.id === id)
    if (!entry)
      return
    const titleRef = this.#titles.get(entry)
    if (titleRef && titleRef.value !== title)
      titleRef.value = title
    if (!entry.window.closed && entry.window.document.title !== title)
      entry.window.document.title = title
  }
}

export const contentWindows = new ContentWindows()
