import type { BrowserPasswordOptions } from '@buddy-shared/browser/browserInteraction'
import { createSharedComposable } from '@vueuse/core'
import { shallowReactive } from 'vue'

export const useBrowserPasswordPanels = createSharedComposable(() => shallowReactive(new Set<string>()))

export function browserPasswordTitle(mode?: BrowserPasswordOptions['mode']) {
  switch (mode) {
    case 'login': return 'desktop.context.browserLoginRequired'
    case 'otp': return 'desktop.context.browserOtpRequired'
    default: return 'desktop.context.browserPasswordRequired'
  }
}
