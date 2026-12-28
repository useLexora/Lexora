import type { CrepeLocale } from '@milkdown/crepe'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { EditorView } from '@codemirror/view'
import { Crepe, CrepeFeature } from '@milkdown/crepe'
import { setCodeMirrorTheme } from '@milkdown/crepe/feature/code-mirror'
import { editorViewCtx } from '@milkdown/kit/core'
import { Plugin } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'
import '@milkdown/crepe/theme/common/style.css'
import './markdownReading.scss'

const tableMenuIcon = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><circle cx="3" cy="8" r="1.4"/><circle cx="8" cy="8" r="1.4"/><circle cx="13" cy="8" r="1.4"/></svg>'

const chinese: Partial<CrepeLocale> = {
  'common.confirm': '确定',
  'format.bold': '加粗',
  'format.italic': '斜体',
  'format.strikethrough': '删除线',
  'format.inlineCode': '行内代码',
  'format.inlineMath': '行内公式',
  'format.link': '链接',
  'format.footnote': '脚注',
  'block.heading1': '一级标题',
  'block.heading2': '二级标题',
  'block.heading3': '三级标题',
  'block.heading4': '四级标题',
  'block.heading5': '五级标题',
  'block.heading6': '六级标题',
  'block.quote': '引用',
  'block.divider': '分隔线',
  'block.image': '图片',
  'block.table': '表格',
  'block.frontmatter': '文档元数据',
  'slashMenu.textGroup': '文本',
  'slashMenu.listGroup': '列表',
  'slashMenu.advancedGroup': '高级',
  'slashMenu.text': '正文',
  'slashMenu.bulletList': '无序列表',
  'slashMenu.orderedList': '有序列表',
  'slashMenu.taskList': '任务列表',
  'slashMenu.codeBlock': '代码块',
  'slashMenu.math': '公式',
  'blockHandle.add': '插入',
  'link.placeholder': '粘贴链接',
  'link.copy': '复制链接',
  'link.edit': '编辑链接',
  'link.remove': '取消链接',
  'image.upload': '插入图片',
  'image.uploadFile': '选择图片',
  'image.pasteLink': '或输入图片路径',
  'image.caption': '图片说明',
  'code.searchLanguage': '搜索语言',
  'code.noResult': '无结果',
  'code.noLanguage': '文本',
  'code.copy': '复制',
  'code.edit': '编辑',
  'code.hide': '隐藏',
  'code.preview': '预览',
  'table.addRow': '添加行',
  'table.addColumn': '添加列',
  'table.deleteRow': '删除行',
  'table.deleteColumn': '删除列',
  'table.alignLeft': '左对齐',
  'table.alignCenter': '居中',
  'table.alignRight': '右对齐',
}

// Read document offsets rather than concatenating highlighted spans and line widgets.
export function readCodeSelection(content: HTMLElement, range: Range): string | null {
  const view = EditorView.findFromDOM(content)
  if (!view || view.contentDOM !== content || !content.contains(range.commonAncestorContainer))
    return null
  const from = view.posAtDOM(range.startContainer, range.startOffset)
  const to = view.posAtDOM(range.endContainer, range.endOffset)
  return view.state.doc.sliceString(from, to)
}

type CodeMirrorTheme = Parameters<typeof setCodeMirrorTheme>[0]

export function createReadingEditor(root: HTMLElement, options: {
  text: string
  name: string
  language: string
  isDark?: boolean
  resolveImage?: MarkdownImageResolver
  edit: (text: string) => void
}) {
  let source = options.text
  let applying = false
  let dark = options.isDark ?? false
  let darkCodeTheme: CodeMirrorTheme | undefined
  // Crepe defaults CodeMirror to `oneDark`. Light mode drops that extension so
  // `basicSetup`'s `defaultHighlightStyle` and Crepe's light base theme apply.
  const codeTheme = (): CodeMirrorTheme => (dark && darkCodeTheme ? darkCodeTheme : [])
  const crepe = new Crepe({
    root,
    ariaLabel: options.name,
    defaultValue: source,
    preserveSource: true,
    locale: options.language === 'zh-CN' ? chinese : {},
    features: {
      [CrepeFeature.Placeholder]: false,
      [CrepeFeature.Toolbar]: false,
      [CrepeFeature.BlockEdit]: false,
    },
    featureConfigs: {
      // A virtual caret prepends a DOM node, toggling the first block's :first-child margin on selection.
      [CrepeFeature.Cursor]: { virtual: false },
      [CrepeFeature.ListItem]: {
        orderedListMarkers: ['decimal'],
        checkBoxCheckedIcon: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="m8 12 3 3 5-6" fill="none" stroke="var(--buddy-surface-base)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        checkBoxUncheckedIcon: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
      },
      [CrepeFeature.Table]: {
        selectCellOnClick: false,
        colDragHandleIcon: tableMenuIcon,
        rowDragHandleIcon: tableMenuIcon,
      },
      [CrepeFeature.ImageBlock]: {
        resizable: false,
        blockUploadPlaceholderText: options.language === 'zh-CN' ? '图片路径或 HTTPS 链接' : 'Image path or HTTPS URL',
        inlineUploadPlaceholderText: options.language === 'zh-CN' ? '图片路径或 HTTPS 链接' : 'Image path or HTTPS URL',
        async proxyDomURL(url) {
          try {
            const result = await options.resolveImage?.(url)
            if (result?.kind === 'local')
              return result.src
            return result?.kind !== 'unavailable' && /^https:\/\//i.test(url) && URL.canParse(url) ? url : ''
          }
          catch {
            return ''
          }
        },
      },
    },
  })
  // Feature configs run first in registration order, so the default dark theme
  // is already injected when this runs and can be reused across mode switches.
  crepe.editor.config((ctx) => {
    if (!ctx.isInjected('CodeMirrorThemeCtx'))
      return
    darkCodeTheme = ctx.get<CodeMirrorTheme, 'CodeMirrorThemeCtx'>('CodeMirrorThemeCtx')
    setCodeMirrorTheme(codeTheme())(ctx)
  })
  // The debounced markdownUpdated event can arrive after a save or mode switch.
  // Publish document transactions immediately, ignoring selection and host updates.
  crepe.editor.use($prose(() => new Plugin({
    props: { attributes: { 'data-markdown-quote-root': '' } },
    view: () => ({
      update(view, previous) {
        if (applying || previous.doc === view.state.doc)
          return
        const markdown = crepe.getMarkdown()
        if (source !== markdown) {
          source = markdown
          options.edit(markdown)
        }
      },
    }),
  })))
  return {
    crepe,
    readCodeSelection,
    setLanguage(language: string) {
      crepe.setLocale(language === 'zh-CN' ? chinese : {})
    },
    setTheme(isDark: boolean) {
      if (dark === isDark)
        return
      dark = isDark
      crepe.editor.action((ctx) => {
        if (ctx.isInjected('CodeMirrorThemeCtx'))
          setCodeMirrorTheme(codeTheme())(ctx)
      })
    },
    setText(text: string) {
      if (text === source)
        return
      applying = true
      try {
        const composing = crepe.editor.action(ctx => ctx.get(editorViewCtx).composing)
        crepe.setMarkdown(text, { addToHistory: false, origin: 'working-copy' })
        if (!composing && crepe.getMarkdown() !== text)
          return false
        source = text
      }
      finally {
        applying = false
      }
    },
  }
}
