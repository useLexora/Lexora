import type { InjectionKey, Ref } from 'vue'
import { computed, hasInjectionContext, inject, provide } from 'vue'

interface ContentWindowScope {
  ownerDocument: Readonly<Ref<Document>>
  overlayTarget?: Readonly<Ref<HTMLElement | undefined>>
}

export const contentWindowScopeKey: InjectionKey<ContentWindowScope> = Symbol('content-window')
const mainDocument = computed(() => document)
const defaultOverlay = computed(() => undefined)

export function provideContentWindowScope(scope: ContentWindowScope) {
  provide(contentWindowScopeKey, scope)
}

export function useContentWindowScope(toolbar?: () => HTMLElement | null | undefined) {
  const scope = hasInjectionContext() ? inject(contentWindowScopeKey, null) : null
  const ownerDocument = scope?.ownerDocument ?? mainDocument
  const overlayTarget = scope?.overlayTarget ?? defaultOverlay
  const ownerWindow = computed(() => ownerDocument.value.defaultView ?? window)
  const toolbarHost = computed(() => {
    const target = toolbar?.()
    return target?.ownerDocument === ownerDocument.value ? target : null
  })
  return { ownerDocument, ownerWindow, overlayTarget, toolbarHost }
}
