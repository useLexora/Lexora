import type { ExtensionManifest, ExtensionMetadata } from './extensionManifest'
import { resolveBuddyLocale } from '../i18n/buddyLocale'

export function extensionDisplay(manifest: ExtensionMetadata, language: string) {
  const translation = manifest.localizations?.[resolveBuddyLocale(language)]
  return {
    name: translation?.name ?? manifest.name,
    description: translation?.description ?? manifest.description,
    tags: translation?.tags ?? manifest.tags,
  }
}

export function extensionNavigationTitle(manifest: ExtensionManifest, language: string) {
  const title = manifest.contributes.navigation?.title ?? manifest.name
  return title === manifest.name ? extensionDisplay(manifest, language).name : title
}
