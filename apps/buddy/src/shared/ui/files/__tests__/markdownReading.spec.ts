// @vitest-environment jsdom
import { tableBlockConfig } from '@milkdown/kit/component/table-block'
import { editorViewCtx } from '@milkdown/kit/core'
import { TextSelection } from '@milkdown/kit/prose/state'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { findQuoteTextRanges } from '@/shared/ui/selection/quoteText'
import { readResourceTextSelection } from '@/shared/ui/selection/resourceQuoteSelection'
import { createReadingEditor } from '../markdownReading'
import MarkdownReading from '../MarkdownReading.vue'

beforeEach(() => {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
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
