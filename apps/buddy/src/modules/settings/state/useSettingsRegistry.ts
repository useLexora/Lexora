import type { ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { BuddyLocale } from '@buddy-shared/i18n/buddyLocale'
import type { ThemeDescriptor } from '@buddy-shared/theme/themeDocument'
import type { Ref } from 'vue'
import type { SettingsText } from '../model/settingsRegistry'
import { onScopeDispose, shallowRef, watch } from 'vue'
import { builtinSettings } from '../model/builtinSettings'
import { extensionSettingsLocation } from '../model/settingsNavigation'
import { SettingsRegistry } from '../model/settingsRegistry'

export function activeSettingsExtensions(installed: readonly ExtensionStatus[]): ExtensionStatus[] {
  return installed.filter(plugin => plugin.enabled && plugin.compatible && plugin.state !== 'blocked')
}

export function useSettingsRegistry(installed: Readonly<Ref<ExtensionStatus[]>>) {
  const registry = new SettingsRegistry()
  registry.register('settings', builtinSettings)
  const modules = shallowRef(registry.modules)
  const unsubscribe = registry.subscribe(() => modules.value = registry.modules)
  const registrations = new Map<string, { fingerprint: string, dispose: () => void }>()
  watch(installed, (plugins) => {
    const active = activeSettingsExtensions(plugins)
    for (const [id, registration] of registrations) {
      if (!active.some(plugin => plugin.manifest.id === id)) {
        registration.dispose()
        registrations.delete(id)
      }
    }
    for (const plugin of active) {
      const { id, localizations, contributes: { settings, shells } } = plugin.manifest
      const fingerprint = JSON.stringify([plugin.revision, plugin.iconUrl, settings, shells, localizations])
      if (registrations.get(id)?.fingerprint === fingerprint)
        continue
      const title = (entry: { id: string, title: string }): SettingsText => localizations
        ? language => localizations[language]?.settings?.[entry.id]?.title ?? entry.title
        : entry.title
      const dispose = registry.register(id, {
        modules: settings.modules.map(module => ({ ...module, title: title(module), iconUrl: plugin.iconUrl, fill: !!module.view, requiresRuntime: false })),
        groups: settings.groups.map(group => ({ ...group, title: title(group), ...(shells?.settingsGroup === group.id ? { shells: { extensionId: id, revision: plugin.revision, candidates: shells.candidates } } : {}) })),
        items: settings.items.map(item => ({ id: item.id, group: item.group, order: item.order, kind: 'plugin', field: { extensionId: id, revision: plugin.revision, item, localizations } })),
      })
      registrations.set(id, { fingerprint, dispose })
    }
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(unsubscribe)
  function themeText(theme: ThemeDescriptor, language: BuddyLocale) {
    const translation = theme.extensionId ? installed.value.find(plugin => plugin.manifest.id === theme.extensionId)?.manifest.localizations?.[language] : undefined
    return { label: translation?.themeLabels?.[theme.id] ?? theme.label, packageName: translation?.name ?? theme.packageName }
  }
  return { modules, themeText, extensionLocation: (id: string) => extensionSettingsLocation(modules.value, id) }
}

export type SettingsRegistryState = ReturnType<typeof useSettingsRegistry>
