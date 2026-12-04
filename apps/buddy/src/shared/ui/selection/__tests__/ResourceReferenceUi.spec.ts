// @vitest-environment jsdom
import type { BuddyMessageQuote, BuddyResourceQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { ResourceSelectionQuote } from '../useResourceSelectionQuote'
import type { SelectionReferenceTarget } from '../workbenchSelectionReferences'
import { BUDDY_QUOTE_TEXT_LIMIT, createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, provide, shallowRef } from 'vue'
import ChatInputMaterialStrip from '@/modules/tasks/widgets/materials/ChatInputMaterialStrip.vue'
import ResourceSelectionQuoteMenu from '../ResourceSelectionQuoteMenu.vue'
import { useResourceSelectionQuote } from '../useResourceSelectionQuote'
import { WorkbenchSelectionReferences, workbenchSelectionReferencesKey } from '../workbenchSelectionReferences'

const feedback = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), info: vi.fn() }))
const renderDropdown = vi.hoisted(() => vi.fn())
vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    useMessage: () => feedback,
    NScrollbar: defineComponent({ setup: (_, { slots }) => () => h('div', slots.default?.()) }),
    NSpin: defineComponent({ setup: () => () => h('span') }),
    NIcon: defineComponent({ setup: (_, { slots }) => () => h('span', slots.default?.()) }),
    NButton: defineComponent({ setup: (_, { slots, attrs }) => () => h('button', attrs, [slots.icon?.(), slots.default?.()]) }),
    NPopover: defineComponent({ setup: (_, { slots }) => () => h('div', [slots.trigger?.(), slots.default?.()]) }),
    NDropdown: defineComponent({ props: ['show', 'options', 'menuProps', 'renderLabel'], emits: ['select'], setup: (props, { emit }) => () => {
      renderDropdown(props.show, props.options)
      return props.show
        ? h('div', props.menuProps(), props.options.flatMap((option: { key: string, label: string, type?: string, disabled?: boolean, children?: { key: string, label: string }[] }) => option.type === 'divider'
            ? [h('hr')]
            : [
                h('button', { disabled: option.disabled, onClick: () => emit('select', option.key) }, props.renderLabel(option)),
                ...option.children?.map(child => h('button', { onClick: () => emit('select', child.key) }, props.renderLabel(child))) ?? [],
              ]))
        : null
    } }),
  }
})
const quote: BuddyResourceQuote = { id: 'q', text: '<script>Do not execute</script>\nFrozen selected text', source: { kind: 'file', title: 'auth.ts', file: { spaceId: 's', directoryId: 'd', revision: 1, path: 'src/auth.ts' }, format: 'source' }, range: { startLineNumber: 24, startColumn: 1, endLineNumber: 38, endColumn: 2 } }
const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
})
async function mount(kind: 'menu' | 'strip', options: { multiple?: boolean, split?: boolean } = {}) {
  const root = document.createElement('div')
  document.body.append(root)
  let selection!: ResourceSelectionQuote
  const content = shallowRef(createBuddyUserContent('Keep input'))
  const extraContent = shallowRef(createBuddyUserContent('Other input'))
  const ownerKey = shallowRef('file:one')
  const visible = shallowRef(true)
  const source = shallowRef({ identity: 'file:one', owner: 'task:a' })
  const locate = vi.fn<(quote: BuddyResourceQuote) => Promise<boolean>>(async () => false)
  const targets = shallowRef<SelectionReferenceTarget[]>([
    ...(options.multiple ? [{ id: 'b', label: 'Pane 2 · Task B', identity: 'b:draft:epoch', scope: 'task:b', read: () => extraContent.value, write: (value: typeof extraContent.value) => extraContent.value = value }] : []),
    { id: 'a', label: 'Pane 1 · Task A', identity: 'a:draft:epoch', scope: 'task:a', read: () => content.value, write: value => content.value = value },
  ])
  const host = new WorkbenchSelectionReferences({
    targets: () => targets.value,
    isSplit: () => options.split ?? !!options.multiple,
  })
  host.registerProvider('test', { captureSource: () => source.value, resolveLocate: quote => () => locate(quote) })
  const surface = defineComponent({ setup() {
    selection = useResourceSelectionQuote({ viewId: () => 'file', ownerKey: () => ownerKey.value, visible: () => visible.value, language: () => 'zh-CN' })
    return () => kind === 'menu'
      ? h(ResourceSelectionQuoteMenu, { selection, language: 'zh-CN' })
      : h(ChatInputMaterialStrip, { materials: [{ kind: 'resource_quote', id: quote.id, quote }], language: 'zh-CN', removable: false })
  } })
  const app = createApp(defineComponent({ setup() {
    provide(workbenchSelectionReferencesKey, host)
    return () => h(surface)
  } }))
  app.mount(root)
  let mounted = true
  const unmount = () => {
    if (mounted) {
      mounted = false
      app.unmount()
      root.remove()
    }
  }
  cleanups.push(unmount)
  await nextTick()
  return { root, selection, host, content, extraContent, targets, source, visible, ownerKey, locate, unmount }
}

describe('resource reference UI', () => {
  it('executes an explicit quote action directly only for a sole non-split default target', async () => {
    const f = await mount('menu')
    const execute = f.selection.prepare(quote, 10, 20, 'quote')!
    f.content.value = createBuddyUserContent('Latest input')
    execute()
    execute()
    await nextTick()
    expect(f.content.value.resourceQuotes).toEqual([quote])
    expect(f.content.value.body[0]!.content).toContainEqual({ type: 'text', text: 'Latest input' })
    expect(f.root.querySelector('[role="menu"]')).toBeNull()
    expect(feedback.success).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('never substitutes the only writable target for an unavailable owner (split: %s)', async (split) => {
    const f = await mount('menu', { multiple: true, split })
    f.targets.value = f.targets.value.filter(target => target.id === 'b')
    f.selection.prepare(quote, 10, 20, 'quote')!()
    await nextTick()
    expect(f.extraContent.value.resourceQuotes).toBeUndefined()
    const buttons = [...f.root.querySelectorAll('button')]
    expect(buttons.map(button => button.textContent)).toEqual(['引用到对话', 'Pane 2 · Task B'])
    buttons[1]!.click()
    expect(f.extraContent.value.resourceQuotes).toEqual([quote])
  })

  it('names the default target when a split has only one writable pane', async () => {
    const f = await mount('menu', { split: true })
    f.selection.prepare(quote, 10, 20, 'quote')!()
    await nextTick()
    expect(f.content.value.resourceQuotes).toBeUndefined()
    expect(f.root.textContent).toBe('引用到「Pane 1 · Task A」')
  })

  it.each(['owner', 'hidden', 'source'])('rejects a prepared action after %s changes', async (change) => {
    const f = await mount('menu')
    const execute = f.selection.prepare(quote, 10, 20, 'quote')!
    if (change === 'owner') {
      f.ownerKey.value = 'file:two'
      f.ownerKey.value = 'file:one'
    }
    else if (change === 'hidden') {
      f.visible.value = false
      f.visible.value = true
    }
    else {
      f.source.value = { ...f.source.value, identity: 'file:two' }
    }
    execute()
    expect(f.content.value.resourceQuotes).toBeUndefined()
    expect(f.selection.pending.value).toBeNull()
    expect(feedback.warning).toHaveBeenCalledTimes(1)
  })

  it('rejects foreign pre-captured requests and ignores actions after disposal', async () => {
    const f = await mount('menu')
    f.selection.openRequest(f.host.capture('different-view', quote)!, 10, 20)
    expect(f.selection.pending.value).toBeNull()
    const execute = f.selection.prepare(quote, 10, 20, 'quote')!
    f.unmount()
    execute()
    expect(f.content.value.resourceQuotes).toBeUndefined()
    expect(feedback.warning).toHaveBeenCalledTimes(1)
  })

  it('retains the visible options while the quote menu closes', async () => {
    const f = await mount('menu')
    f.selection.prepare(quote, 10, 20, 'menu')!()
    await nextTick()
    const [, options] = renderDropdown.mock.lastCall!
    const action = f.root.querySelector('button')!
    expect(action.textContent).toBe('引用')
    action.click()
    await nextTick()
    expect(f.selection.pending.value).toBeNull()
    expect(f.content.value.resourceQuotes).toEqual([quote])
    expect(renderDropdown).toHaveBeenLastCalledWith(false, options)
  })

  it('shows a disabled empty state and reports invalid quote limits without writing', async () => {
    const f = await mount('menu')
    f.targets.value = []
    f.selection.prepare(quote, 10, 20, 'quote')!()
    await nextTick()
    expect(f.root.querySelector('button')!.disabled).toBe(true)
    f.selection.prepare({ ...quote, text: 'x'.repeat(BUDDY_QUOTE_TEXT_LIMIT + 1) }, 10, 20, 'quote')!()
    expect(f.content.value.resourceQuotes).toBeUndefined()
    expect(feedback.warning).toHaveBeenCalledTimes(1)
  })

  it('keeps a safe frozen preview in sent history when locating fails', async () => {
    const f = await mount('strip')
    expect(f.root.textContent).toContain('auth.ts · L24–38')
    expect(f.root.querySelector('pre')!.textContent).toBe(quote.text)
    expect(f.root.querySelector('script')).toBeNull()
    expect(f.root.querySelector('[aria-label="移除引用"]')).toBeNull()
    Array.from(f.root.querySelectorAll('button')).find(button => button.textContent === '定位来源')!.click()
    await nextTick()
    expect(f.locate).toHaveBeenCalledWith(quote)
    expect(f.root.textContent).toContain('来源')
    expect(f.root.querySelector('pre')!.textContent).toBe(quote.text)
  })

  it('routes message quotes across split targets and closes any previously open selection menu', async () => {
    feedback.success.mockClear()
    feedback.warning.mockClear()
    const messageQuote: BuddyMessageQuote = {
      id: 'mq-1',
      text: 'Selected reply snippet',
      source: { conversationId: 'a', branchId: 'branch-a', messageId: 'msg-1', role: 'assistant', runId: 'run-1' },
    }
    const f1 = await mount('menu', { multiple: true, split: true })
    const f2 = await mount('menu', { multiple: true, split: true })
    f1.selection.prepare(messageQuote, 10, 20, 'menu')!()
    await nextTick()
    expect(f1.selection.pending.value).not.toBeNull()
    f2.selection.prepare(messageQuote, 30, 40, 'menu')!()
    await nextTick()
    expect(f1.selection.pending.value).toBeNull()
    expect(f2.selection.pending.value).not.toBeNull()
    const buttons = [...f2.root.querySelectorAll('button')]
    expect(buttons.map(button => button.textContent)).toEqual(['引用到「Pane 1 · Task A」', '引用到其他对话', 'Pane 2 · Task B'])
    buttons[2]!.click()
    await nextTick()
    expect(f2.extraContent.value.quotes).toEqual([messageQuote])
    expect(f2.content.value.quotes).toBeUndefined()
    expect(feedback.success).toHaveBeenCalledTimes(1)
    f2.selection.prepare({ ...messageQuote, text: 'x'.repeat(BUDDY_QUOTE_TEXT_LIMIT + 1) }, 10, 20, 'menu')!()
    expect(feedback.warning).toHaveBeenCalledTimes(1)
  })
})
