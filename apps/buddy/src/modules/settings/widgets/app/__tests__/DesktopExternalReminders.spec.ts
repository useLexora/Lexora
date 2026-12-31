// @vitest-environment jsdom
import type { LexoraConfig } from '@buddy-electron/shared/desktopApi'
import type { DeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelSnapshot } from '@buddy-shared/messageChannels/messageChannelApi'
import { NMessageProvider } from 'naive-ui'
import { expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import DesktopNotificationsSettings from '../DesktopNotificationsSettings.vue'

it.each(['rules', 'history'])('opens external %s only on demand even with system notifications off', { timeout: 15_000 }, async (dialog) => {
  const target = { targetId: 'team', bindingId: 'binding' }
  const rule: DeliveryRule = { ruleId: 'rule', revision: 2, enabled: true, trigger: 'failed', scope: 'global', targets: [target], content: 'status' }
  const snapshot: MessageChannelSnapshot = {
    providers: [],
    connections: [{ connectionId: 'bot', providerId: 'telegram', name: 'Bot', protocol: 'telegram-bot', enabled: true, status: 'ready' }],
    targets: [{ ...target, name: 'Team', connectionId: 'bot' }],
  }
  const updateSettings = vi.fn(async () => true)
  const onChanged = vi.fn(() => () => {})
  const listRules = vi.fn(async ({ scope }: { scope: string }) => scope === 'global' ? [rule] : [])
  const listDeliveries = vi.fn(async () => ({ items: [], nextCursor: null }))
  const list = vi.fn(async () => snapshot)
  vi.stubGlobal('lexoraDesktop', {
    notificationSounds: { stopPreview: async () => {} },
    localChat: {
      delivery: { onChanged, listRules, listDeliveries },
      messageChannels: { onChanged, list },
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp(() => h(NMessageProvider, null, {
    default: () => h(DesktopNotificationsSettings, {
      config: { desktop: { notificationsEnabled: false } } as LexoraConfig,
      error: null,
      language: 'en-US',
      updateSettings,
    }),
  }))
  try {
    app.mount(root)
    expect(root.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    expect(onChanged).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(listRules).not.toHaveBeenCalled()
    expect(listDeliveries).not.toHaveBeenCalled()
    const label = dialog === 'rules' ? 'Configure external reminders' : 'Delivery history'
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes(label))!
    button.click()
    // Let v-if start the lazy import before polling the dialog content.
    await nextTick()
    await vi.dynamicImportSettled()
    if (dialog === 'rules') {
      await vi.waitFor(() => expect(document.body.textContent).toContain('Failure · On'), { timeout: 4000 })
      expect(document.body.textContent).toContain('Pending approval · Off')
      expect(document.body.textContent).not.toContain('Full reply')
      expect(listDeliveries).not.toHaveBeenCalled()
    }
    else {
      await vi.waitFor(() => expect(document.body.textContent).toContain('No deliveries yet.'), { timeout: 4000 })
      expect(listDeliveries).toHaveBeenCalledExactlyOnceWith({})
      expect(listRules).not.toHaveBeenCalled()
    }
    expect(updateSettings).not.toHaveBeenCalled()
  }
  finally {
    app.unmount()
    root.remove()
  }
})
