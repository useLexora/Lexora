// @vitest-environment jsdom
import type { ExplorerNode } from '../treeCollection'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import ExplorerTree from '../ExplorerTree.vue'

interface Anchor { key: string, offset: number }

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})
afterEach(() => vi.unstubAllGlobals())

function mountTree(saved?: Anchor | null, location?: { path: string }, selectedKey: string | null = null) {
  const expandedKeys = shallowRef<string[]>([])
  const commands: Array<[string, string | undefined]> = []
  const opened: string[] = []
  const anchor = shallowRef(saved)
  const ready = shallowRef(false)
  const reveal = shallowRef(location)
  const nodes = shallowRef<ExplorerNode[]>(Array.from({ length: 80 }, (_, i) => ({ key: `${i}`, label: `item ${i}`, kind: 'file' })))
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp({
    render: () => h(ExplorerTree, {
      'language': 'zh-CN',
      'nodes': nodes.value,
      'expandedKeys': expandedKeys.value,
      'selectedKey': selectedKey,
      'onCommand': (command: string, node: ExplorerNode | null) => commands.push([command, node?.key]),
      'onSelect': (key: string) => opened.push(key),
      'anchor': anchor.value,
      'anchorReady': saved !== undefined && ready.value,
      'reveal': reveal.value,
      'onRevealed': () => reveal.value = undefined,
      'onUpdate:anchor': (value: Anchor | null | undefined) => anchor.value = value,
    }),
  })
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const list = root.querySelector<HTMLElement>('.v-vl')!
  Object.defineProperty(list, 'offsetHeight', { value: 96 })
  Object.defineProperty(list, 'scrollTo', { value: ({ top }: ScrollToOptions) => list.scrollTop = top ?? 0 })
  function scroll(top: number) {
    list.scrollTop = top
    list.dispatchEvent(new Event('scroll'))
  }
  function press(key: string) {
    const tree = root.querySelector<HTMLElement>('[role=tree]')!
    tree.focus()
    tree.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  }
  return { root, list, anchor, ready, reveal, nodes, scroll, expandedKeys, commands, opened, press }
}

it('waits for restored directories and locates the saved row by key and in-row offset, not a stale absolute scrollTop', async () => {
  const tree = mountTree({ key: '35', offset: 7 })
  tree.nodes.value = [{ key: 'inserted', label: 'inserted', kind: 'file' }, ...tree.nodes.value]
  await nextTick()
  expect(tree.list.scrollTop).toBe(0)
  tree.ready.value = true
  await nextTick()
  expect(tree.list.scrollTop).toBe(4 + 36 * 24 + 7)
  tree.scroll(4 + 13 * 24 + 11)
  await nextTick()
  expect(tree.anchor.value).toEqual({ key: '12', offset: 11 })
  tree.nodes.value = tree.nodes.value.slice(1)
  await nextTick()
  expect(tree.list.scrollTop).toBe(4 + 13 * 24 + 11)
  tree.scroll(0)
  expect(tree.anchor.value).toBeNull()
})

it('drops a missing or blocked anchor without jumping later, and does not opt other trees into scroll tracking', async () => {
  for (const key of ['missing', '5']) {
    const tree = mountTree({ key, offset: 5 })
    tree.nodes.value[5]!.disabled = true
    tree.ready.value = true
    await nextTick()
    expect(tree.anchor.value).toBeNull()
    tree.nodes.value = [...tree.nodes.value, { key, label: key, kind: 'file' }]
    await nextTick()
    expect(tree.list.scrollTop).toBe(0)
  }
  const other = mountTree()
  other.scroll(250)
  expect(other.anchor.value).toBeUndefined()
})

it('prioritizes an explicit reveal and handles repeated reveals without following arbitrary row refreshes', async () => {
  const tree = mountTree({ key: '15', offset: 9 })
  tree.reveal.value = { path: '70' }
  tree.ready.value = true
  await nextTick()
  expect(tree.list.scrollTop).toBe(4 + 71 * 24 - 96)
  expect(tree.reveal.value).toBeUndefined()
  tree.scroll(100)
  tree.nodes.value = [...tree.nodes.value]
  await nextTick()
  expect(tree.list.scrollTop).toBe(100)
  const reopened = mountTree(tree.anchor.value, tree.reveal.value)
  reopened.ready.value = true
  await nextTick()
  expect(reopened.list.scrollTop).toBe(100)
  reopened.reveal.value = { path: '70' }
  await nextTick()
  expect(reopened.list.scrollTop).toBe(4 + 71 * 24 - 96)
})

it('routes keyboard commands to a late explicit target without taking DOM focus or opening a document', async () => {
  const target: ExplorerNode = { key: 'src/deep/doc.txt', label: 'doc.txt', kind: 'file' }
  const tree = mountTree(null, { path: target.key }, target.key)
  const editor = document.body.appendChild(document.createElement('input'))
  onTestFinished(() => editor.remove())
  editor.focus()
  const folder: ExplorerNode = { key: 'src', label: 'src', kind: 'directory' }
  const rootRows = tree.nodes.value
  tree.expandedKeys.value = ['src', 'src/deep']
  tree.nodes.value = [...rootRows, folder]
  await nextTick()
  tree.nodes.value = [...rootRows, { ...folder, children: [{ key: 'src/deep', label: 'deep', kind: 'directory', children: [target] }] }]
  tree.ready.value = true
  await nextTick()
  expect(tree.list.scrollTop).toBeGreaterThan(0)
  expect(document.activeElement).toBe(editor)
  tree.press('F2')
  tree.press('Delete')
  expect(tree.commands).toEqual([['rename', target.key], ['trash', target.key]])
  expect(tree.opened).toEqual([])
})

it('keeps keyboard navigation on the selected document when restoring only a scroll anchor', async () => {
  const tree = mountTree({ key: '50', offset: 3 }, undefined, '3')
  tree.ready.value = true
  await nextTick()
  expect(tree.list.scrollTop).toBe(4 + 50 * 24 + 3)
  tree.press('F2')
  expect(tree.commands).toEqual([['rename', '3']])
  expect(tree.opened).toEqual([])
})

it('does not consume a failed reveal until a retry makes the requested row available', async () => {
  const tree = mountTree(null, { path: 'target' })
  tree.ready.value = true
  await nextTick()
  expect(tree.reveal.value).toEqual({ path: 'target' })
  const target = { key: 'target', label: 'target', kind: 'directory' as const }
  tree.nodes.value = [...tree.nodes.value, { ...target, disabled: true }]
  await nextTick()
  expect(tree.reveal.value).toEqual({ path: 'target' })
  expect(tree.list.scrollTop).toBe(0)
  tree.nodes.value = [...tree.nodes.value.slice(0, -1), target]
  await nextTick()
  expect(tree.reveal.value).toBeUndefined()
  expect(tree.list.scrollTop).toBe(4 + 81 * 24 - 96)
})

it('lets manual navigation supersede a pending location even while directories are loading', async () => {
  const tree = mountTree({ key: '15', offset: 9 }, { path: '70' })
  await nextTick()
  tree.root.querySelector('[role=tree]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
  await nextTick()
  expect(tree.reveal.value).toBeUndefined()
  expect(tree.anchor.value).toBeNull()
  tree.ready.value = true
  await nextTick()
  expect(tree.list.scrollTop).toBe(0)
})
