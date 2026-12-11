// @vitest-environment jsdom
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import { expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import DesktopFileSpacePicker from '../DesktopFileSpacePicker.vue'

function spaceFixture(): LocalSpace {
  const now = '2026-10-14T00:00:00.000Z'
  return {
    id: 'space-a',
    name: 'Project Space',
    icon: 'folder',
    iconColor: 'default',
    memoryScope: 'space_only',
    activeRunCount: 0,
    additionalDirectories: [],
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    primaryDirectory: {
      id: 'dir-a',
      spaceId: 'space-a',
      root: '/workspace/project',
      canonicalRoot: '/workspace/project',
      revision: 1,
      accessGrantedAt: now,
      resourcesTrustedAt: now,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    },
  }
}

it('renders DesktopFileSpacePicker into the provided overlayTarget and emits the chosen directory', async () => {
  const host = document.createElement('div')
  const overlay = document.createElement('div')
  document.body.append(host, overlay)
  const show = shallowRef(true)
  const selected: Array<[string, string]> = []
  const app = createApp({
    render: () => h(DesktopFileSpacePicker, {
      'show': show.value,
      'onUpdate:show': (value: boolean) => { show.value = value },
      'spaces': [spaceFixture()],
      'overlayTarget': overlay,
      'language': 'zh-CN',
      'onSelect': (spaceId: string, directoryId: string) => selected.push([spaceId, directoryId]),
    }),
  })
  app.mount(host)
  try {
    await vi.waitFor(() => expect(overlay.querySelector('[data-testid="file-space-picker"]')).not.toBeNull())
    overlay.querySelector<HTMLButtonElement>('.desktop-file-space-picker__space')!.click()
    await nextTick()
    expect(selected).toEqual([['space-a', 'dir-a']])
    expect(show.value).toBe(false)
  }
  finally {
    app.unmount()
    host.remove()
    overlay.remove()
  }
})
