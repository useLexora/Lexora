// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { useDocumentImagePreview } from '../useDocumentImagePreview'

it('opens a pending document image by its scoped source without intercepting links or unsupported sources', async () => {
  const root = document.createElement('div')
  const src = 'lexora-file://task-media/?conversationId=task&path=photo.png'
  const app = createApp({
    setup() {
      const { preview, openImage } = useDocumentImagePreview(() => 'zh-CN')
      const image = (url: string) => h('img', { class: 'desktop-markdown-image', src: url, alt: 'Photo' })
      return () => h('article', { onClick: openImage }, [h('a', image(src)), image('file:///photo.png'), image(src), h('output', preview.value?.src)])
    },
  })
  app.mount(root)
  try {
    const [link, unsupported, pending] = root.querySelectorAll('img')
    const click = (image: HTMLImageElement) => image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(click(link!)).toBe(true)
    expect(click(unsupported!)).toBe(true)
    expect(pending!.naturalWidth).toBe(0)
    expect(click(pending!)).toBe(false)
    await nextTick()
    expect(root.querySelector('output')?.textContent).toBe(src)
  }
  finally {
    app.unmount()
  }
})
