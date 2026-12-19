import type { ExtensionMetadata } from '@buddy-shared/extensions/extensionManifest'

export { extensionDisplay, extensionNavigationTitle } from '@buddy-shared/extensions/extensionDisplay'

export function extensionSearchText(manifest: ExtensionMetadata) {
  const translations = Object.values(manifest.localizations ?? {})
  return [manifest.id, manifest.author, manifest.name, manifest.description, ...manifest.tags, ...translations.flatMap(entry => [entry.name, entry.description, ...entry.tags ?? []])].join(' ').toLowerCase()
}
