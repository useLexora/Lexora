import { createSharedComposable } from '@vueuse/core'
import { shallowReactive } from 'vue'

export const useBrowserPasswordPanels = createSharedComposable(() => shallowReactive(new Set<string>()))
