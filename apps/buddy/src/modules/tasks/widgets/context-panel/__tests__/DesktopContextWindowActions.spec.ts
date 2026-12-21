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

it('groups active bindings by space in the target overlay and selects the exact directory', async () => {
  const space = spaceFixture()
  const primary = space.primaryDirectory!
  const windowsPath = 'E:\\Projects\\workflow\\see-jobflow'
  const spaces: LocalSpace[] = [
    {
      ...space,
      additionalDirectories: [
        { ...primary, id: 'dir-b', root: windowsPath },
        { ...primary, id: 'dir-c', root: '/removed', revokedAt: primary.createdAt },
        { ...primary, id: 'dir-d', root: '/workspace/other' },
      ],
    },
    {
      ...space,
      id: 'space-b',
      primaryDirectory: null,
      additionalDirectories: [{ ...primary, spaceId: 'space-b', id: 'dir-e', root: '/notes/one\\two' }],
    },
    { ...space, id: 'empty', primaryDirectory: null },
  ]
  const host = document.createElement('div')
  const overlay = document.createElement('div')
  document.body.append(host, overlay)
  const show = shallowRef(true)
  const selected: Array<[string, string]> = []
  const app = createApp({
    render: () => h(DesktopFileSpacePicker, {
      'show': show.value,
      'onUpdate:show': (value: boolean) => { show.value = value },
      spaces,
      'overlayTarget': overlay,
      'language': 'zh-CN',
      'onSelect': (spaceId: string, directoryId: string) => selected.push([spaceId, directoryId]),
    }),
  })
  app.mount(host)
  try {
    await vi.waitFor(() => expect(overlay.querySelector('[data-testid="file-space-picker"]')).not.toBeNull())
    const groups = overlay.querySelectorAll('fieldset')
    expect(groups).toHaveLength(2)
    expect(Array.from(groups, group => group.querySelector('legend')?.textContent?.trim())).toEqual([space.name, space.name])
    const choices = groups[0]!.querySelectorAll('button')
    expect(Array.from(choices, button => button.textContent)).toEqual([primary.root, windowsPath, '/workspace/other'])
    const segments = (button: HTMLButtonElement) => Array.from(button.querySelectorAll('span > span'), segment => segment.textContent)
    expect(segments(choices[1]!)).toEqual(['E:\\', 'Projects\\', 'workflow\\', 'see-jobflow'])
    expect(groups[0]!.textContent?.match(/附加目录/g)).toHaveLength(1)
    expect(groups[1]!.textContent).not.toContain('主目录')
    expect(groups[1]!.textContent).toContain('附加目录')
    const other = groups[1]!.querySelector('button')!
    expect(segments(other)).toEqual(['/', 'notes/', 'one\\two'])
    other.click()
    await nextTick()
    expect(selected).toEqual([['space-b', 'dir-e']])
    expect(show.value).toBe(false)
  }
  finally {
    app.unmount()
    host.remove()
    overlay.remove()
  }
})
