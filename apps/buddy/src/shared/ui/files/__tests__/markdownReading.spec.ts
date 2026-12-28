// @vitest-environment jsdom
import { EditorView } from '@codemirror/view'
import { tableBlockConfig } from '@milkdown/kit/component/table-block'
import { editorViewCtx } from '@milkdown/kit/core'
import { TextSelection } from '@milkdown/kit/prose/state'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { findQuoteTextRanges } from '@/shared/ui/selection/quoteText'
import { readResourceTextSelection } from '@/shared/ui/selection/resourceQuoteSelection'
import { createReadingEditor, readCodeSelection } from '../markdownReading'
import MarkdownReading from '../MarkdownReading.vue'
import sample from './markdownReadingSample.md?raw'

beforeEach(() => {
  class Observer {
    private disconnected = false

    constructor(private readonly callback?: IntersectionObserverCallback) {}

    observe(target: Element) {
      // CodeMirror code blocks defer mounting until they enter the viewport.
      if (target.closest?.('.milkdown-code-block')) {
        queueMicrotask(() => {
          if (!this.disconnected)
            this.callback?.([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
        })
      }
    }

    unobserve() {}

    disconnect() {
      this.disconnected = true
    }
  }
  vi.stubGlobal('IntersectionObserver', Observer)
  vi.stubGlobal('ResizeObserver', Observer)
})
afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function open(text: string) {
  const edit = vi.fn()
  const root = document.body.appendChild(document.createElement('div'))
  const reader = createReadingEditor(root, {
    text,
    name: '案件.md',
    language: 'zh-CN',
    edit,
    resolveImage: path => ({ kind: 'local', src: `https://example.org/${path}` }),
  })
  await reader.crepe.create()
  const view = reader.crepe.editor.action(ctx => ctx.get(editorViewCtx))
  return { reader, view, edit, root }
}

it('reads partial CodeMirror lines with indentation, blank lines and tabs from the live document', () => {
  const view = new EditorView({ parent: document.body, doc: 'first\n  const value = 1\n\n\treturn value\nlast' })
  try {
    const range = document.createRange()
    const start = view.domAtPos(view.state.doc.line(2).from)
    const end = view.domAtPos(view.state.doc.line(4).from + 7)
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    expect(readCodeSelection(view.contentDOM, range)).toBe('  const value = 1\n\n\treturn')
    expect(readCodeSelection(view.dom, range)).toBeNull()
    range.selectNodeContents(document.body)
    expect(readCodeSelection(view.contentDOM, range)).toBeNull()
  }
  finally {
    view.destroy()
  }
})

it('quotes multi-line code from the rendered editor and locates it for highlighting', async () => {
  const { reader, root, edit } = await open('前段\n\n```js\nfunction run() {\n  return 1\n\n}\n```\n')
  root.className = 'markdown-reading'
  try {
    await vi.waitFor(() => expect(root.querySelector('.cm-content')).toBeTruthy())
    const code = root.querySelector<HTMLElement>('.cm-content')!
    const view = EditorView.findFromDOM(code)!
    // Select from the middle of line 2 through the indented second line.
    const text = view.state.doc.toString()
    const range = code.ownerDocument.createRange()
    const startDom = view.domAtPos(text.indexOf('on run'))
    const endDom = view.domAtPos(text.indexOf('return 1') + 'return 1'.length)
    range.setStart(startDom.node, startDom.offset)
    range.setEnd(endDom.node, endDom.offset)
    const selection = code.ownerDocument.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const source = { kind: 'file', title: '代码.md', format: 'markdown', file: { spaceId: 's', directoryId: 'd', revision: 1, path: '代码.md' } } as const
    const quote = readResourceTextSelection(root, selection, source, readCodeSelection)
    expect(quote?.text).toBe('on run() {\n  return 1')
    const highlight = findQuoteTextRanges(root, quote!)
    expect(highlight).toHaveLength(2)
    expect(highlight.map(range => range.toString()).join('\n')).toBe(quote!.text)
    expect(edit).not.toHaveBeenCalled()
  }
  finally {
    await reader.crepe.destroy()
  }
})

it('keeps task controls editable in the reading comparison sample', async () => {
  const { reader, root, edit } = await open(sample)
  try {
    expect(root.querySelectorAll('.label.checked')).toHaveLength(2)
    expect(root.querySelectorAll('.label.unchecked')).toHaveLength(1)
    expect(root.querySelectorAll('.children > .content-dom > p')).toHaveLength(9)
    expect(reader.crepe.getMarkdown()).toBe(sample)
    expect(edit).not.toHaveBeenCalled()
    root.querySelector('.label.unchecked')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    await nextTick()
    expect(root.querySelectorAll('.label.checked')).toHaveLength(3)
    expect(reader.crepe.getMarkdown()).toContain('[x] 未完成丙')
    expect(reader.crepe.getMarkdown()).toContain('![图片](demo.png)')
  }
  finally {
    await reader.crepe.destroy()
  }
})

it('preserves untouched Markdown and synchronously publishes only user edits', async () => {
  const original = '---\ntitle: 案件\n---\n\n# 标题\n\n正文\n\n|a|b|\n|-|-|\n|1|2|\n\n![证据](./a.png)\n\n```mermaid\ngraph LR\n```\n\n说明[^1]\n\n[^1]: 注释\n'
  const { reader, view, edit, root } = await open(original)
  try {
    expect(reader.crepe.getMarkdown()).toBe(original)
    expect(root.querySelector('[contenteditable="true"]')).toBeTruthy()
    expect(edit).not.toHaveBeenCalled()
    let pos = -1
    view.state.doc.descendants((node, offset) => {
      if (node.text === '正文')
        pos = offset
    })
    expect(pos).toBeGreaterThan(0)
    view.dispatch(view.state.tr.insertText('新', pos))
    expect(edit).toHaveBeenCalledExactlyOnceWith(original.replace('正文', '新正文'))
    reader.setText(edit.mock.calls[0]![0])
    reader.setText('# 外部更新\n')
    expect(view.state.doc.textContent).toBe('外部更新')
    expect(edit).toHaveBeenCalledTimes(1)
  }
  finally {
    await reader.crepe.destroy()
  }
})

it('mounts the reading surface, follows external edits and does not persist temporary image URLs', async () => {
  const text = ref('# 文档\n')
  const edit = vi.fn()
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(() => h(MarkdownReading, { text: text.value, name: '文档.md', language: 'zh-CN', onEdit: edit }))
  app.mount(root)
  try {
    await vi.waitFor(() => expect(root.querySelector('h1')?.textContent).toBe('文档'))
    const heading = root.querySelector('h1')!
    const selection = document.getSelection()!
    selection.selectAllChildren(heading)
    const quote = readResourceTextSelection(root, selection, {
      kind: 'file',
      title: '文档.md',
      format: 'markdown',
      file: { spaceId: 's', directoryId: 'd', revision: 1, path: '文档.md' },
    })
    expect(quote).toMatchObject({ text: '文档', textOffset: 0 })
    expect(findQuoteTextRanges(root, quote!).map(range => range.toString())).toEqual(['文档'])
    expect(root.querySelector('.milkdown-toolbar, .milkdown-block-handle, .milkdown-slash-menu')).toBeNull()
    selection.removeAllRanges()
    text.value = '# 已更新\n'
    await nextTick()
    expect(root.querySelector('h1')?.textContent).toBe('已更新')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['x'], 'image.png')] } })
    root.querySelector('h1')!.dispatchEvent(paste)
    expect(paste.defaultPrevented).toBe(true)
    expect(edit).not.toHaveBeenCalled()
  }
  finally {
    app.unmount()
  }
})

it('keeps the first heading in place when switching between a caret and a text selection', async () => {
  const { reader, view, edit } = await open('# 标题\n\n正文\n\n|项目|金额|\n|---|---|\n|租金|280|\n')
  try {
    const heading = view.dom.querySelector('h1')!
    expect(view.dom.classList.contains('virtual-cursor-enabled')).toBe(false)
    view.focus()
    for (const text of ['正文', '租金']) {
      let pos = -1
      view.state.doc.descendants((node, offset) => {
        if (node.text === text)
          pos = offset
      })
      expect(pos).toBeGreaterThan(0)
      for (const end of [pos, pos + text.length, pos]) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos, end)))
        expect(view.dom.firstElementChild).toBe(heading)
      }
    }
    expect(edit).not.toHaveBeenCalled()
  }
  finally {
    await reader.crepe.destroy()
  }
})

it('keeps table actions while blocking drag reordering only on the menu handles', async () => {
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(() => h(MarkdownReading, { text: '|项目|金额|\n|---|---|\n|租金|280|\n', name: '表格.md', language: 'zh-CN' }))
  app.mount(root)
  try {
    await vi.waitFor(() => expect(root.querySelectorAll('.cell-handle')).toHaveLength(2))
    const drag = () => new Event('dragstart', { bubbles: true, cancelable: true })
    for (const handle of root.querySelectorAll('.cell-handle')) {
      expect(handle.querySelectorAll('circle')).toHaveLength(3)
      expect(handle.dispatchEvent(drag())).toBe(false)
    }
    expect(root.querySelectorAll('.button-group button')).toHaveLength(5)
    expect(root.querySelectorAll('.add-button')).toHaveLength(2)
    expect(root.querySelector('.markdown-reading')!.dispatchEvent(drag())).toBe(true)
  }
  finally {
    app.unmount()
  }
})

it('updates image paths and removes references without rewriting neighboring text', async () => {
  const { reader, view, edit } = await open('![图](old.png)\n\n保留正文\n')
  try {
    const image = view.state.doc.firstChild!
    expect(image.type.name).toBe('image-block')
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...image.attrs, src: 'new.png' }))
    expect(edit.mock.lastCall?.[0]).toContain('new.png')
    expect(edit.mock.lastCall?.[0]).not.toContain('example.org')
    view.dispatch(view.state.tr.delete(0, image.nodeSize))
    expect(edit.mock.lastCall?.[0].trim()).toBe('保留正文')
  }
  finally {
    await reader.crepe.destroy()
  }
})

it('edits table cells without writing resolved image addresses to disk', async () => {
  const { reader, view, root, edit } = await open('|金额|\n|---|\n|100|\n\n![截图](img.png)\n')
  try {
    expect(reader.crepe.editor.action(ctx => ctx.get(tableBlockConfig.key).selectCellOnClick)).toBe(false)
    expect(root.querySelector('td')?.textContent).toContain('100')
    let pos = -1
    view.state.doc.descendants((node, offset) => {
      if (node.text === '100')
        pos = offset
    })
    view.dispatch(view.state.tr.insertText('200', pos, pos + 3))
    expect(edit.mock.calls[0]?.[0]).toContain('200')
    expect(reader.crepe.getMarkdown()).toContain('![截图](img.png)')
  }
  finally {
    await reader.crepe.destroy()
  }
})
