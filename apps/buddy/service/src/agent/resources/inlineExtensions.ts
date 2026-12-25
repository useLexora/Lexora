import type { EventBus, ExtensionAPI, LoadExtensionsResult, ToolDefinition } from '../contracts/session'
import type { BuddyInProcessExtension } from '../extensions/BuddyInProcessExtension'
import { inputObserver, registerContextReader } from '../native/contextHandlers'

type Extension = LoadExtensionsResult['extensions'][number]
type Runtime = LoadExtensionsResult['runtime']
type Listener = (value: unknown) => void
type Handler = (...args: unknown[]) => Promise<unknown>

// Inline factories receive only the API used by approved Buddy extensions.
// Runtime actions are bound by the owning session after all factories succeed.
export function createInlineExtensions() {
  const channels = new Map<string, Set<Listener>>()
  const tools = new Map<string, Extension>()
  let invalid: string | undefined
  const check = () => {
    if (invalid !== undefined)
      throw new Error(invalid)
  }
  const runtime = {
    flagValues: new Map(),
    pendingNamespaces: new Map(),
    pendingProviderRegistrations: [],
    pendingNativeProviderRegistrations: [],
    pendingVirtualModelRegistrations: [],
    assertActive: check,
    invalidate(reason = 'Buddy extension is no longer active') {
      invalid ??= reason
      channels.clear()
      tools.clear()
    },
    refreshTools() {},
    reportError() {},
    mcpServers: { list: () => [], setChangeListener() {} },
  } as unknown as Runtime
  const result: LoadExtensionsResult = { extensions: [], errors: [], runtime }
  async function load({ name, factory, hidden }: BuddyInProcessExtension) {
    const path = `<inline:${name}>`
    const extension: Extension = {
      path,
      resolvedPath: path,
      sourceInfo: { path, source: 'inline', scope: 'temporary', origin: 'top-level' },
      hidden,
      replaceable: false,
      handlers: new Map(),
      tools: new Map(),
      messageRenderers: new Map(),
      commands: new Map(),
      flags: new Map(),
      shortcuts: new Map(),
    }
    const events: EventBus = {
      on(channel, handler) {
        check()
        const listeners = channels.get(channel) ?? new Set<Listener>()
        channels.set(channel, listeners)
        const listener: Listener = (value) => {
          const failed = (error: unknown) => runtime.reportError({ extensionPath: path, event: channel, error: String(error) })
          try {
            void Promise.resolve(handler(value)).catch(failed)
          }
          catch (error) {
            failed(error)
          }
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      emit(channel, value) {
        check()
        for (const handler of [...channels.get(channel) ?? []])
          handler(value)
      },
    }
    const api = {
      events,
      on(event: string, callback: Handler) {
        check()
        // Keep registrations distinct even if two factories share a handler.
        const handler: Handler = (...args) => callback(...args)
        const handlers = extension.handlers.get(event) ?? []
        handlers.push(inputObserver(handler, callback))
        extension.handlers.set(event, handlers)
        return () => {
          const index = handlers.indexOf(handler)
          if (index >= 0)
            handlers.splice(index, 1)
        }
      },
      registerTool(definition: ToolDefinition) {
        check()
        const owner = tools.get(definition.name)
        if (owner && owner !== extension)
          throw new Error('Duplicate tool registration')
        tools.set(definition.name, extension)
        extension.tools.set(definition.name, { definition, sourceInfo: extension.sourceInfo })
        runtime.refreshTools()
      },
      registerFlag(name: string, options: Parameters<ExtensionAPI['registerFlag']>[1]) {
        check()
        if (options.default !== undefined) {
          if ((options.type === 'boolean') !== (typeof options.default === 'boolean'))
            throw new Error('Invalid default flag value')
          runtime.flagValues.set(name, options.default)
        }
        extension.flags.set(name, { name, extensionPath: path, ...options })
      },
      getFlag: (name: string) => {
        check()
        return extension.flags.has(name) ? runtime.flagValues.get(name) : undefined
      },
      getActiveTools: () => {
        check()
        return runtime.getActiveTools()
      },
      getAllTools: () => {
        check()
        return runtime.getAllTools()
      },
      getSettings: () => {
        check()
        return runtime.getSettings()
      },
      getPendingNamespaces: () => {
        check()
        return [...runtime.pendingNamespaces.values()]
      },
      setActiveTools: (names: string[]) => {
        check()
        runtime.setActiveTools(names)
      },
      appendEntry: (type: string, data: unknown) => {
        check()
        runtime.appendEntry(type, data)
      },
    }
    await factory(api as ExtensionAPI)
    registerContextReader(factory, extension.handlers.get('context'))
    registerContextReader(factory, extension.handlers.get('context_with_system'))
    result.extensions.push(extension)
  }
  return { load, result }
}
