import type { ExtensionDataSnapshot, ExtensionDataSource } from '@buddy-shared/extensions/extensionData'
import type { ExtensionContext } from '../extensionContext'
import type { ExtensionSurface } from '../widgets/useExtensionViews'
import { watch } from 'vue'
import { ExtensionDataClient } from './ExtensionDataClient'

export function extensionDataGrants(context: ExtensionContext, surface: ExtensionSurface): readonly ExtensionDataSource[] {
  const plugin = context.state.installed.value.find(plugin => plugin.manifest.id === surface.input.extensionId)
  return plugin?.enabled && plugin.compatible ? plugin.manifest.permissions.data : []
}

export function extensionDataSources(context: ExtensionContext, surface: ExtensionSurface): readonly ExtensionDataSource[] {
  const plugin = context.state.installed.value.find(plugin => plugin.manifest.id === surface.input.extensionId)
  return plugin?.enabled && plugin.compatible && plugin.generation === surface.session?.generation && !['failed', 'blocked'].includes(plugin.state) ? plugin.manifest.permissions.data : []
}
export function createExtensionDataClient(context: ExtensionContext, surface: ExtensionSurface, publish: (update: { id: string, snapshot: ExtensionDataSnapshot | null }) => void): ExtensionDataClient {
  return new ExtensionDataClient({
    sources: () => extensionDataSources(context, surface),
    canWriteRepository: () => surface.visible && surface.eligible && surface.ready && surface.active && context.state.installed.value.some(plugin =>
      plugin.manifest.id === surface.input.extensionId && plugin.generation === surface.session?.generation
      && plugin.enabled && plugin.compatible && !['failed', 'blocked'].includes(plugin.state) && plugin.manifest.permissions.repositoryWrite),
    binding: (source) => {
      if (!surface.eligible || (!surface.visible && (source === 'repository.changes' || source === 'repository.history')))
        return null
      return context.data?.binding(surface.input, source) ?? null
    },
    publish,
    observeChanges(listener) {
      const stopScope = context.data?.observeChanges(surface.input, listener)
      const stopPolicy = watch(() => [surface.eligible, surface.visible, surface.session?.token, extensionDataSources(context, surface).join(',')], listener, { flush: 'sync' })
      return () => {
        stopPolicy()
        stopScope?.()
      }
    },
  })
}
