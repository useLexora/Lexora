import type { ComputedRef, InjectionKey } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'

export type MarkdownRemoteImagePolicy = 'block' | 'allow'

export type MarkdownImageResolution
  = | { kind: 'default' }
    | { kind: 'local', src: string }
    | { kind: 'unavailable' }

export type MarkdownImageReference = (src: string) => string | undefined
export type MarkdownImageResolver = (src: string) => MarkdownImageResolution | Promise<MarkdownImageResolution>

interface MarkdownImageContext {
  reference: ComputedRef<MarkdownImageReference | undefined>
  resolve: ComputedRef<MarkdownImageResolver | undefined>
  remoteImages: ComputedRef<MarkdownRemoteImagePolicy>
  language: ComputedRef<BuddyLocale>
}

export const markdownImageContextKey: InjectionKey<MarkdownImageContext> = Symbol('markdownImageContext')

export type RemoteImagePrompt = (placeholder: HTMLElement, src: string, alt: string) => (() => void) | undefined
export const remoteImagePromptKey: InjectionKey<RemoteImagePrompt> = Symbol('remoteImagePrompt')
