// @vitest-environment jsdom
import type { LexoraConfig, LexoraConfigPatch, TaskAttentionMessageType } from '@buddy-electron/shared/desktopApi'
import { lexoraConfigPatchSchema } from '@buddy-electron/shared/desktopApiSchemas'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, readonly, shallowRef } from 'vue'
import { TASK_ATTENTION_CUSTOM_PALETTE } from '@/shared/ui/taskAttention'
import DesktopTaskAttentionSettings from '../DesktopTaskAttentionSettings.vue'

vi.hoisted(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }))
})
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  document.body.innerHTML = ''
})

async function mount(overrides: Partial<Record<TaskAttentionMessageType, { enabled?: boolean, color?: string }>> = {}) {
  const preferences = {
    approval: { enabled: true, color: 'warning' },
    answer: { enabled: true, color: 'warning' },
    unread_completed: { enabled: true, color: 'success' },
    unread_failed: { enabled: true, color: 'danger' },
    spaceMerge: true,
    ...overrides,
  }
  const config = shallowRef<LexoraConfig>({ desktop: { chat: { taskAttention: preferences } } } as unknown as LexoraConfig)
  const settings = readonly(config)
  const patches: LexoraConfigPatch[] = []
  const updateSettings = vi.fn(async (patch: LexoraConfigPatch) => {
    // The settings store hands the component a deep readonly proxy; the IPC bridge only accepts plain data.
    structuredClone(patch)
    lexoraConfigPatchSchema.parse(patch)
    patches.push(patch)
    return true
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(DesktopTaskAttentionSettings, {
      config: settings.value,
      error: null,
      language: 'zh-CN',
      updateSettings,
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  await nextTick()
  return { root, patches, updateSettings }
}

function role<T extends HTMLElement = HTMLElement>(root: ParentNode, name: string) {
  return root.querySelector<T>(`[data-role="${name}"]`)!
}

describe('task attention settings', () => {
  it('orders each row as default palette, custom palette and switch', async () => {
    const { root } = await mount()
    const controls = role(root, 'default-palette-approval').parentElement!
    const children = [...controls.children]
    const defaults = role(root, 'default-palette-approval')
    const custom = role(root, 'custom-palette-approval')
    const toggle = role(root, 'switch-approval')
    expect(children.indexOf(defaults)).toBeGreaterThanOrEqual(0)
    expect(children.indexOf(custom)).toBeGreaterThan(children.indexOf(defaults))
    expect(children.indexOf(toggle)).toBeGreaterThan(children.indexOf(custom))
  })

  it('sends a plain single-entry patch when a default colour is picked', async () => {
    const { root, patches } = await mount()
    const swatches = [...role(root, 'default-palette-unread_failed').querySelectorAll<HTMLButtonElement>('button')]
    expect(swatches.map(button => button.getAttribute('aria-label'))).toEqual(['绿色', '橙色', '粉红', '紫色', '淡蓝'])
    swatches[0]!.click()
    await nextTick()
    expect(patches).toEqual([{ desktop: { chat: { taskAttention: { unread_failed: { color: 'success' } } } } }])
  })

  it('sends the picked heatmap colour and marks the metallic and pale cells', async () => {
    const { root, patches } = await mount()
    role(root, 'custom-palette-unread_failed').click()
    await nextTick()
    await nextTick()
    const grid = role(document.body, 'custom-grid-unread_failed')
    const cells = [...grid.querySelectorAll<HTMLButtonElement>('button')]
    expect(cells).toHaveLength(TASK_ATTENTION_CUSTOM_PALETTE.flatMap(row => row.colors).length)
    expect(cells[0]!.getAttribute('aria-label')).toBe('红 最浅 #C58681')
    expect(role(grid, 'custom-row-gold').querySelectorAll('.is-metal')).toHaveLength(5)
    expect(role(grid, 'custom-row-red').querySelectorAll('.is-metal')).toHaveLength(0)
    expect(role(grid, 'custom-row-white').querySelectorAll('.is-pale')).toHaveLength(5)
    const picked = TASK_ATTENTION_CUSTOM_PALETTE[0]!.colors[0]!
    cells[0]!.click()
    await nextTick()
    expect(patches.at(-1)).toEqual({ desktop: { chat: { taskAttention: { unread_failed: { color: picked } } } } })
  })

  it('shows a saved custom colour on the trigger and in the honeycomb', async () => {
    const { root } = await mount({ unread_failed: { color: '#7c5cff' } })
    const trigger = role(root, 'custom-palette-unread_failed')
    expect(trigger.classList.contains('is-selected')).toBe(true)
    trigger.click()
    await nextTick()
    await nextTick()
    const cells = [...role(document.body, 'custom-grid-unread_failed').querySelectorAll<HTMLButtonElement>('button')]
    expect(cells.some(cell => cell.getAttribute('aria-checked') === 'true')).toBe(false)
    expect(root.querySelector('[data-role="default-palette-unread_failed"] .is-selected')).toBeNull()
  })

  it('toggles the pulse switch through a plain patch', async () => {
    const { root, patches } = await mount()
    role(root, 'switch-approval').click()
    await nextTick()
    expect(patches.at(-1)).toEqual({ desktop: { chat: { taskAttention: { approval: { enabled: false } } } } })
  })

  it('offers the space merge switch and saves it through a plain patch', async () => {
    const { root, patches } = await mount()
    expect(root.textContent).toContain('空间通知归并')
    role(root, 'space-merge-switch').click()
    await nextTick()
    expect(patches.at(-1)).toEqual({ desktop: { chat: { taskAttention: { spaceMerge: false } } } })
  })
})
