import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { watch } from 'vue'
import { desktopThemeSnapshot } from '@/theme/desktopThemeState'
import { desktopTypography } from '@/theme/desktopTypography'

interface MonacoEnvironmentGlobal {
  MonacoEnvironment?: {
    getWorker: () => Worker
  }
}

let monacoPromise: Promise<typeof Monaco> | null = null
let stopTheme: (() => void) | null = null
let themeSubscribers = 0
let appliedTheme: (typeof desktopThemeSnapshot.value)['active'] | null = null

async function createDesktopMonaco(): Promise<typeof Monaco> {
  if (typeof document !== 'undefined' && document.documentElement.lang === 'zh-CN')
    await import('monaco-editor/nls/lang/zh-cn.js')
  const global = globalThis as typeof globalThis & MonacoEnvironmentGlobal
  global.MonacoEnvironment = { getWorker: () => new EditorWorker() }
  const registrations = Promise.all([
    import('monaco-editor/features/codicon/register.js'),
    import('monaco-editor/features/contextmenu/register.js'),
    import('monaco-editor/features/find/register.js'),
    import('monaco-editor/features/clipboard/register.js'),
    import('monaco-editor/languages/definitions/bat/register.js'),
    import('monaco-editor/languages/definitions/css/register.js'),
    import('monaco-editor/languages/definitions/html/register.js'),
    import('monaco-editor/languages/definitions/java/register.js'),
    import('monaco-editor/languages/definitions/javascript/register.js'),
    import('monaco-editor/languages/definitions/markdown/register.js'),
    import('monaco-editor/languages/definitions/powershell/register.js'),
    import('monaco-editor/languages/definitions/python/register.js'),
    import('monaco-editor/languages/definitions/rust/register.js'),
    import('monaco-editor/languages/definitions/scss/register.js'),
    import('monaco-editor/languages/definitions/shell/register.js'),
    import('monaco-editor/languages/definitions/typescript/register.js'),
    import('monaco-editor/languages/definitions/xml/register.js'),
    import('monaco-editor/languages/definitions/yaml/register.js'),
  ])
  return Promise.all([
    import('monaco-editor/editor/editor.api.js'),
    registrations,
    import('monaco-editor/languages/definitions/powershell/powershell.js'),
    import('monaco-editor/languages/definitions/shell/shell.js'),
    import('monaco-editor/languages/definitions/bat/bat.js'),
  ]).then(([monaco, , powershell, shell, bat]) => {
    monaco.languages.setMonarchTokensProvider('powershell', powershell.language)
    monaco.languages.setMonarchTokensProvider('shell', shell.language)
    monaco.languages.setMonarchTokensProvider('bat', bat.language)
    return monaco
  })
}

export function loadDesktopMonaco(): Promise<typeof Monaco> {
  monacoPromise ??= createDesktopMonaco()
  return monacoPromise.then((monaco) => {
    syncDesktopMonacoTheme(monaco)
    return monaco
  })
}

export function observeDesktopMonacoTheme(monaco: typeof Monaco, editor: Monaco.editor.IStandaloneCodeEditor | Monaco.editor.IStandaloneDiffEditor): () => void {
  const stopTypography = watch(() => desktopTypography.value.mono, fontFamily => editor.updateOptions({ fontFamily }), { immediate: true })
  if (!themeSubscribers++) {
    stopTheme = watch(() => desktopThemeSnapshot.value.active, () => syncDesktopMonacoTheme(monaco), { immediate: true })
  }
  let disposed = false
  return () => {
    if (disposed)
      return
    disposed = true
    stopTypography()
    if (!--themeSubscribers) {
      stopTheme?.()
      stopTheme = null
    }
  }
}

function syncDesktopMonacoTheme(monaco: typeof Monaco): void {
  const theme = desktopThemeSnapshot.value.active
  if (appliedTheme === theme)
    return
  const { colors: c, descriptor } = theme
  monaco.editor.defineTheme('buddy', {
    base: descriptor.appearance === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: ['comment', 'keyword', 'string', 'number', 'function', 'type', 'variable', 'operator'].map(token => ({ token, foreground: c[`syntax-${token}` as keyof typeof c].slice(1, 7) })),
    colors: {
      'focusBorder': c.focus,
      'editor.background': c.editor,
      'editor.foreground': c['editor-fg'],
      'editorLineNumber.foreground': c['editor-gutter'],
      'editor.lineHighlightBackground': c['editor-line'],
      'editorCursor.foreground': c['editor-cursor'],
      'editor.selectionBackground': c['text-selection'],
      'editor.inactiveSelectionBackground': c['text-selection-inactive'],
      'editor.selectionHighlightBackground': c['text-selection-match'],
      'diffEditor.insertedTextBackground': c['diff-added'],
      'diffEditor.removedTextBackground': c['diff-removed'],
      'list.hoverBackground': c.hover,
      'list.activeSelectionBackground': c.selected,
      'list.activeSelectionForeground': c['selected-fg'],
      'list.inactiveSelectionBackground': c['text-selection-inactive'],
      'list.inactiveSelectionForeground': c['selected-fg'],
      'list.focusBackground': c.selected,
      'list.focusForeground': c['selected-fg'],
    },
  })
  monaco.editor.setTheme('buddy')
  appliedTheme = theme
}
