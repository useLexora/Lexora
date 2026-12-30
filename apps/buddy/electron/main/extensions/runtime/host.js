import { copyEventSnapshot } from '../../../../shared/events/eventSnapshot'
import { createExtensionInferenceClient } from '../../../../shared/extensions/extensionInferenceClient'
import { messageChannelConcurrency, validateMessageChannelPlan } from '../../../../shared/extensions/extensionMessageChannels'
import { createExtensionNetworkClient, createExtensionResourceClient } from '../../../../shared/extensions/extensionResourceClient'
import { createExtensionWorkers } from '../../../../shared/extensions/extensionWorkers'
import { createThemeClient } from '../../../../shared/theme/themeClient'
import { ExtensionHostEvents } from './ExtensionHostEvents'

const bridge = window.lexoraExtensionHost
const lifetime = new AbortController()
const workers = createExtensionWorkers(new URL('/__package/', location.href), lifetime.signal, Worker)
addEventListener('pagehide', () => lifetime.abort(), { once: true })
const commands = new Map()
const cleanupCallbacks = new Map()
lifetime.signal.addEventListener('abort', () => {
  for (const callbacks of cleanupCallbacks.values()) callbacks.controller.abort()
  cleanupCallbacks.clear()
}, { once: true })
const agentTools = new Map()
const agentActions = new Map()
const conditions = new Map()
const conditionEvaluations = new Map()
const agentInvocations = new Map()
const channelInvocations = new Map()
const source = new ExtensionHostEvents()
const events = source.events
const subscriptions = new Set()
const themeListeners = new Set()
let entry
let manifest
let context
let registrationError = null
let activated = false
const interactions = new Map()
const code = (error, method) => /^EXTENSION_[A-Z_]+$/.test(error?.message) ? error.message : method === 'activate' ? 'EXTENSION_ACTIVATION_FAILED' : 'EXTENSION_OPERATION_FAILED'
const request = (method, params = null) => bridge.request(method, params)
function executionCapabilities(invocationId, signal) {
  const scoped = (method, params = null) => {
    signal.throwIfAborted()
    return request('invocation.request', { invocationId, method, params })
  }
  return Object.freeze({
    resources: createExtensionResourceClient(scoped),
    network: createExtensionNetworkClient(scoped),
    inference: createExtensionInferenceClient(scoped, events),
    storage: Object.freeze({ get: () => scoped('storage.get'), set: value => scoped('storage.set', { value, version: manifest.dataVersion }) }),
    window: Object.freeze({ styles: Object.freeze({ set: (id, css) => scoped('window.styles.set', { id, css }), remove: id => scoped('window.styles.remove', { id }) }) }),
    views: Object.freeze({ broadcast: message => scoped('views.broadcast', message), open: (type, options = {}) => scoped('views.open', { type, resource: options.resource ?? null, state: options.state ?? {} }) }),
    placements: Object.freeze({ show: (id, options) => scoped('placements.show', { id, ...(typeof options === 'string' ? { instanceId: options } : options ?? {}) }), hide: (id, options) => scoped('placements.hide', { id, ...(typeof options === 'string' ? { instanceId: options } : options ?? {}) }) }),
    notifications: Object.freeze({ show: notification => scoped('notifications.show', notification) }),
  })
}

// Only the package module runs in the disposable worker. The IPC bridge stays in this realm.
async function formatChannelMessage({ invocationId, protocol, text }) {
  if (!activated || !manifest.contributes.messageChannels?.some(channel => channel.protocol === protocol) || channelInvocations.has(invocationId) || channelInvocations.size >= messageChannelConcurrency)
    throw new Error('EXTENSION_MESSAGE_CHANNEL_UNAVAILABLE')
  const controller = new AbortController()
  channelInvocations.set(invocationId, controller)
  const signal = AbortSignal.any([lifetime.signal, controller.signal, AbortSignal.timeout(5000)])
  try {
    const scoped = createExtensionWorkers(new URL('/__package/', location.href), signal, Worker, url => `
      const reply = self.postMessage.bind(self)
      const fail = event => { event.preventDefault(); reply(null) }
      self.addEventListener('error', fail)
      self.addEventListener('unhandledrejection', fail)
      const silent = Object.freeze(Object.fromEntries(Object.keys(console).map(key => [key, () => {}])))
      for (const name of ['console', 'Worker', 'SharedWorker', 'BroadcastChannel', 'importScripts', 'fetch', 'XMLHttpRequest', 'EventSource', 'WebSocket', 'WebSocketStream', 'WebTransport']) {
        Object.defineProperty(self, name, { value: name === 'console' ? silent : undefined, writable: false, configurable: false })
      }
      self.onmessage = async ({ data }) => {
        if (self.origin !== 'null') return reply(null)
        try {
          const { formatMessage } = await import(${JSON.stringify(url)})
          reply(await formatMessage(Object.freeze(data)))
        } catch { reply(null) }
      }`)
    const worker = await scoped.create(manifest.entry, { type: 'module' })
    signal.throwIfAborted()
    const result = await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT'))
      signal.addEventListener('abort', fail, { once: true })
      worker.onmessage = event => resolve(event.data)
      worker.onmessageerror = fail
      worker.onerror = (event) => {
        event.preventDefault()
        fail()
      }
      worker.postMessage({ protocol, text })
    })
    signal.throwIfAborted()
    return validateMessageChannelPlan(result, protocol, text)
  }
  finally {
    controller.abort()
    channelInvocations.delete(invocationId)
  }
}

function cleanupCommand(token, signal) {
  let used = false
  return Object.freeze({ run: async (options) => {
    if (used || signal.aborted || lifetime.signal.aborted)
      throw new Error('EXTENSION_METHOD_DENIED')
    if (typeof options?.confirm !== 'function')
      throw new Error('EXTENSION_TASK_CLEANUP_CONFIRMATION_REQUIRED')
    if (options.onProgress !== undefined && typeof options.onProgress !== 'function')
      throw new Error('EXTENSION_INVALID_ARGUMENT')
    used = true
    const callbacks = { confirm: options.confirm, onProgress: options.onProgress, controller: new AbortController(), used: false }
    const cancel = () => {
      cleanupCallbacks.delete(token)
      callbacks.controller.abort()
    }
    cleanupCallbacks.set(token, callbacks)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await request('taskCleanup.run', { token })
    }
    finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  } })
}

async function confirmCleanup(token, preview) {
  const callbacks = cleanupCallbacks.get(token)
  if (!callbacks || callbacks.used || callbacks.controller.signal.aborted)
    throw new Error('EXTENSION_TASK_CLEANUP_EXPIRED')
  callbacks.used = true
  const { signal } = callbacks.controller
  let cancel
  try {
    const confirmed = await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return callbacks.confirm(Object.freeze({ total: preview.total, skipped: preview.skipped }), signal)
      }),
      new Promise((resolve, reject) => {
        cancel = () => reject(new Error('EXTENSION_TASK_CLEANUP_EXPIRED'))
        signal.addEventListener('abort', cancel, { once: true })
      }),
    ])
    if (signal.aborted || cleanupCallbacks.get(token) !== callbacks)
      throw new Error('EXTENSION_TASK_CLEANUP_EXPIRED')
    if (typeof confirmed !== 'boolean')
      throw new Error('EXTENSION_INVALID_ARGUMENT')
    return confirmed
  }
  finally {
    signal.removeEventListener('abort', cancel)
  }
}

function disposable(cleanup) {
  let disposed = false
  const value = { dispose() {
    if (disposed)
      return
    disposed = true
    subscriptions.delete(value)
    cleanup()
  } }
  subscriptions.add(value)
  return value
}
bridge.subscribe(async ({ id, method, params }) => {
  try {
    let result = null
    if (method === 'ping') {
      // This runs on the plugin's own event loop, independently of unresolved
      // command promises. A slow async operation must not look like a dead host.
      result = null
    }
    else if (method === 'activate' && params.manifest.contributes.messageChannels?.length) {
      manifest = params.manifest
      activated = true
      result = { commands: [] }
    }
    else if (method === 'channel.format') {
      result = await formatChannelMessage(params)
    }
    else if (method === 'channel.cancel') {
      channelInvocations.get(params.invocationId)?.abort()
    }
    else if (method === 'activate') {
      manifest = params.manifest
      source.updatePanes(params.panes ?? [])
      entry = manifest.entry ? await import(`/__package/${manifest.entry}`) : {}
      context = Object.freeze({
        signal: lifetime.signal,
        workers,
        extension: Object.freeze({ id: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion, executionScope: manifest.executionScope ?? 'desktop' }),
        events,
        themes: createThemeClient(input => request('themes.request', input), (listener) => {
          themeListeners.add(listener)
          return disposable(() => themeListeners.delete(listener))
        }),
        subscriptions: { add: (value) => {
          subscriptions.add(value)
          return value
        } },
        commands: { register(id, callback) {
          if (activated || !manifest.contributes.commands.some(command => command.id === id) || commands.has(id) || typeof callback !== 'function') {
            registrationError = new Error('EXTENSION_COMMAND_INVALID')
            throw registrationError
          }
          commands.set(id, callback)
          return disposable(() => {
            commands.delete(id)
            if (activated)
              void request('commands.changed', { commands: [...commands.keys()] }).catch(() => {})
          })
        } },
        window: { styles: Object.freeze({
          set: (id, css) => request('window.styles.set', { id, css }),
          remove: id => request('window.styles.remove', { id }),
        }) },
        workbench: {
          get panes() { return source.panes },
          onPanesChange: listener => events.on('workbench:panes:changed', event => listener(event.data.panes)),
        },
        interactions: { start: async (title) => {
          const id = crypto.randomUUID()
          const controller = new AbortController()
          interactions.set(id, controller)
          try {
            await request('interactions.start', { id, title })
            if (controller.signal.aborted)
              throw new Error('EXTENSION_INTERACTION_ENDED')
            return Object.freeze({ id, signal: controller.signal, end: () => request('interactions.end', { id }) })
          }
          catch (error) {
            controller.abort()
            interactions.delete(id)
            throw error
          }
        } },
        views: { broadcast: message => request('views.broadcast', message), open: (type, options = {}) => request('views.open', { type, resource: options.resource ?? null, state: options.state ?? {} }) },
        placements: { show: (id, options) => request('placements.show', { id, ...(typeof options === 'string' ? { instanceId: options } : options ?? {}) }), hide: (id, options) => request('placements.hide', { id, ...(typeof options === 'string' ? { instanceId: options } : options ?? {}) }) },
        resources: createExtensionResourceClient(request),
        storage: { get: () => request('storage.get'), set: value => request('storage.set', { value, version: manifest.dataVersion }) },
        conditions: {
          register(id, callback) {
            if (activated || !manifest.contributes.conditions?.some(condition => condition.id === id) || conditions.has(id) || typeof callback !== 'function') {
              registrationError = new Error('EXTENSION_CONDITION_INVALID')
              throw registrationError
            }
            conditions.set(id, callback)
            return disposable(() => conditions.delete(id))
          },
          invalidate: (input = {}) => request('conditions.invalidate', input),
        },
        configuration: {
          get: () => request('configuration.get'),
          onChange: listener => source.registerConfigurationApplier(listener),
        },
        agent: { registerTool(id, callback) {
          if (activated || !manifest.contributes.agent?.tools.some(tool => tool.id === id) || agentTools.has(id) || typeof callback !== 'function') {
            registrationError = new Error('EXTENSION_TOOL_INVALID')
            throw registrationError
          }
          agentTools.set(id, callback)
          return disposable(() => agentTools.delete(id))
        }, registerAction(id, callback) {
          if (activated || !manifest.contributes.agent?.actions.some(action => action.id === id) || agentActions.has(id) || typeof callback !== 'function') {
            registrationError = new Error('EXTENSION_ACTION_INVALID')
            throw registrationError
          }
          agentActions.set(id, callback)
          return disposable(() => agentActions.delete(id))
        } },
        shells: Object.freeze({ detect: () => request('shells.detect') }),
        inference: createExtensionInferenceClient(request, events),
        network: createExtensionNetworkClient(request),
        notifications: { show: notification => request('notifications.show', notification) },
        schedules: {
          get: id => request('schedules.get', { id }),
          set: schedule => request('schedules.set', schedule),
          remove: id => request('schedules.remove', { id }),
        },
      })
      const stored = await request('storage.read')
      if (stored.version !== manifest.dataVersion) {
        if (stored.version !== 0 && typeof entry.migrate !== 'function')
          throw new Error('EXTENSION_DATA_MIGRATION_REQUIRED')
        const value = stored.version === 0 ? {} : await entry.migrate(stored.value, stored.version, manifest.dataVersion)
        await request('storage.set', { value, version: manifest.dataVersion })
      }
      if (manifest.entry) {
        if (typeof entry.activate !== 'function')
          throw new Error('EXTENSION_ENTRY_INVALID')
        await entry.activate(context)
      }
      if (registrationError)
        throw registrationError
      if (manifest.contributes.commands.some(command => !commands.has(command.id)))
        throw new Error('EXTENSION_COMMAND_MISSING')
      if (manifest.contributes.agent?.tools.some(tool => !agentTools.has(tool.id)))
        throw new Error('EXTENSION_TOOL_MISSING')
      if (manifest.contributes.agent?.actions.some(action => !agentActions.has(action.id)))
        throw new Error('EXTENSION_ACTION_MISSING')
      if (manifest.contributes.conditions?.some(condition => !conditions.has(condition.id)))
        throw new Error('EXTENSION_CONDITION_MISSING')
      activated = true
      result = { commands: [...commands.keys()] }
    }
    else if (method === 'themes.changed') {
      for (const listener of themeListeners) listener()
    }
    else if (method === 'configuration.changed') {
      if (!activated)
        throw new Error('EXTENSION_HOST_STOPPED')
      try {
        const applied = await source.updateConfiguration({ configuration: params.configuration, changedKeys: params.changedKeys })
        result = { operationId: params.operationId, generation: params.generation, configurationRevision: params.configurationRevision, applied }
      }
      catch { throw new Error('EXTENSION_CONFIGURATION_UPDATE_FAILED') }
    }
    else if (method === 'conditions.evaluate') {
      if (!activated || !conditions.has(params.condition) || conditionEvaluations.size >= 32)
        throw new Error('EXTENSION_CONDITION_UNAVAILABLE')
      const controller = new AbortController()
      conditionEvaluations.set(params.evaluationId, controller)
      const timeout = setTimeout(() => controller.abort(), 2000)
      let cancel
      try {
        const cancelled = new Promise((_, reject) => {
          cancel = () => reject(new Error('EXTENSION_CONDITION_CANCELLED'))
          controller.signal.addEventListener('abort', cancel, { once: true })
        })
        result = await Promise.race([
          Promise.resolve().then(() => conditions.get(params.condition)(Object.freeze({ ...copyEventSnapshot(params.context), signal: controller.signal }), copyEventSnapshot(params.params))),
          cancelled,
        ])
        controller.signal.throwIfAborted()
      }
      catch { throw new Error('EXTENSION_CONDITION_FAILED') }
      finally {
        clearTimeout(timeout)
        controller.signal.removeEventListener('abort', cancel)
        conditionEvaluations.delete(params.evaluationId)
      }
    }
    else if (method === 'conditions.cancel') {
      conditionEvaluations.get(params.evaluationId)?.abort()
    }
    else if (method === 'agent.invoke') {
      if (!activated || !(params.action ? agentActions.has(params.action) : agentTools.has(params.tool)))
        throw new Error('EXTENSION_AGENT_UNAVAILABLE')
      const controller = new AbortController()
      agentInvocations.set(params.invocationId, controller)
      const call = (method, value = null) => {
        controller.signal.throwIfAborted()
        return request('agent.request', { invocationId: params.invocationId, method, params: value })
      }
      try {
        const invocation = Object.freeze({
          signal: controller.signal,
          capabilities: executionCapabilities(params.invocationId, controller.signal),
          task: Object.freeze({ get: () => call('task.get'), messages: () => call('task.messages'), rename: value => call('task.rename', value) }),
          models: Object.freeze({ generateText: (value, preferences) => call('models.generateText', preferences ? { ...value, reasoning: preferences.reasoning } : value) }),
          ...!params.action ? { scope: Object.freeze(await call('task.scope')), artifacts: Object.freeze({ publish: input => call('artifacts.publish', { ...input, resource: { id: input.resource.id } }) }), results: Object.freeze({ addImage: input => call('results.addImage', { resource: { id: input.resource.id } }) }), references: Object.freeze({ list: () => call('references.list'), resolve: (referenceId, options = {}) => call('references.resolve', { ...options, referenceId }) }) } : {},
        })
        result = (params.action ? await agentActions.get(params.action)(Object.freeze({ ...invocation, cause: copyEventSnapshot(params.cause) })) : await agentTools.get(params.tool)(params.input, invocation)) ?? null
      }
      finally {
        controller.abort()
        agentInvocations.delete(params.invocationId)
      }
    }
    else if (method === 'agent.cancel') {
      agentInvocations.get(params.invocationId)?.abort()
    }
    else if (method === 'command') {
      if (!activated || !commands.has(params.command))
        throw new Error('EXTENSION_COMMAND_UNAVAILABLE')
      const controller = new AbortController()
      try {
        result = await commands.get(params.command)(Object.freeze({ signal: controller.signal, language: params.language, capabilities: executionCapabilities(params.scopeId, controller.signal), resource: params.resource, arguments: params.arguments ?? null, invocation: params.invocation ?? null, taskCleanup: params.cleanupToken ? cleanupCommand(params.cleanupToken, controller.signal) : undefined })) ?? null
      }
      finally { controller.abort() }
    }
    else if (method === 'taskCleanup.confirm') {
      result = await confirmCleanup(params.token, params.preview)
    }
    else if (method === 'taskCleanup.cancel') {
      const callbacks = cleanupCallbacks.get(params.token)
      cleanupCallbacks.delete(params.token)
      callbacks?.controller.abort()
    }
    else if (method === 'taskCleanup.progress') {
      const listener = cleanupCallbacks.get(params.token)?.onProgress
      if (listener) {
        try {
          void Promise.resolve(listener(Object.freeze({ ...params.progress }))).catch(() => {})
        }
        catch {}
      }
    }
    else if (method === 'panes') {
      source.updatePanes(params.panes)
    }
    else if (method === 'inference.progress') {
      source.inferenceProgress(params)
    }
    else if (method === 'interactionEnded') {
      interactions.get(params.id)?.abort()
      interactions.delete(params.id)
    }
    else if (method === 'deactivate') {
      lifetime.abort()
      for (const controller of conditionEvaluations.values()) controller.abort()
      conditionEvaluations.clear()
      for (const controller of agentInvocations.values()) controller.abort()
      agentInvocations.clear()
      for (const controller of interactions.values()) controller.abort()
      interactions.clear()
      source.dispose()
      activated = false
      try {
        await entry?.deactivate?.()
      }
      finally {
        for (const item of [...subscriptions].reverse()) {
          try {
            await item.dispose()
          }
          catch {}
        }
        subscriptions.clear()
        commands.clear()
      }
    }
    else {
      throw new Error('EXTENSION_METHOD_DENIED')
    }
    bridge.reply(id, true, result)
  }
  catch (error) {
    if (method === 'activate')
      lifetime.abort()
    bridge.reply(id, false, code(error, method))
  }
})
void request('ready').catch(() => {})
