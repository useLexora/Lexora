// @vitest-environment jsdom
import type { ContentWindow } from '../contentWindows'
import { useMessage } from 'naive-ui'
import { expect, it } from 'vitest'
import { createApp, defineComponent, h, nextTick, shallowRef, Teleport } from 'vue'
import { ContentWindowPopover, ContentWindowTooltip } from '../contentWindowOverlays'
import ContentWindowScope from '../ContentWindowScope.vue'

it('moves the existing view between documents and dismisses its popup only from its own document', async () => {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const child = frame.contentWindow!
  const root = child.document.body.appendChild(child.document.createElement('main'))
  const overlay = child.document.body.appendChild(child.document.createElement('aside'))
  const host = document.body.appendChild(document.createElement('main'))
  const entry = shallowRef<ContentWindow | null>(null)
  const show = shallowRef(false)
  let mounted = 0
  const View = defineComponent({ setup() {
    mounted++
    const message = useMessage()
    return () => h(ContentWindowPopover, {
      'show': show.value,
      'trigger': 'click',
      'animated': false,
      'onUpdate:show': (value: boolean) => {
        show.value = value
        if (value)
          message.info('Window message')
      },
    }, {
      trigger: (triggerProps: Record<string, string>) => h(ContentWindowTooltip, { disabled: show.value }, {
        trigger: () => h('button', triggerProps, 'Open'),
        default: () => 'Help',
      }),
      default: () => h('div', { role: 'menu' }, 'Menu'),
    })
  } })
  const app = createApp({ render: () => h(Teleport, { to: entry.value?.root ?? host }, [h(ContentWindowScope, { entry: entry.value }, () => h(View))]) })
  app.mount(host)
  try {
    entry.value = { id: 'task-a', nativeName: 'child', kind: 'task', window: child, root, overlay }
    await nextTick()
    root.querySelector('button')!.click()
    await nextTick()
    const menu = overlay.querySelector('[role="menu"]')!
    expect(menu?.ownerDocument).toBe(child.document)
    expect(overlay.textContent).toContain('Window message')
    expect(document.body.textContent).not.toContain('Window message')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    menu.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(show.value).toBe(true)
    child.document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(show.value).toBe(false)
    root.querySelector('button')!.click()
    await nextTick()
    child.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(show.value).toBe(false)
    entry.value = null
    await nextTick()
    expect(host.querySelector('button')).toBeTruthy()
    expect(mounted).toBe(1)
  }
  finally {
    app.unmount()
    host.remove()
    frame.remove()
  }
})
