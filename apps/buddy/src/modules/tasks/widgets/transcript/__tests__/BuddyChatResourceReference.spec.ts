// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import BuddyChatResourceReference from '../BuddyChatResourceReference.vue'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  document.body.innerHTML = ''
})

it('exposes the full path as the hover title when available', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(BuddyChatResourceReference, {
      attachment: { name: 'notes.txt', path: '/home/dev/project/notes.txt' },
      language: 'zh-CN',
      resourceId: 'file-1',
    }),
  })
  app.mount(root)
  cleanups.push(() => app.unmount())
  await nextTick()
  const link = root.querySelector<HTMLAnchorElement>('[data-resource-id="file-1"]')
  expect(link?.textContent).toBe('@notes.txt')
  expect(link?.getAttribute('title')).toBe('/home/dev/project/notes.txt')
})

it('falls back to the display name when no path is present', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(BuddyChatResourceReference, {
      attachment: { name: 'clip.png' },
      imageLabel: '截图',
      language: 'zh-CN',
      resourceId: 'img-1',
    }),
  })
  app.mount(root)
  cleanups.push(() => app.unmount())
  await nextTick()
  expect(root.querySelector('[data-resource-id="img-1"]')?.getAttribute('title')).toBe('截图')
})
