import type { editor } from 'monaco-editor/editor/editor.api.js'

export function monacoReadingLine(editor: editor.IStandaloneCodeEditor) {
  const line = editor.getPosition()?.lineNumber
  const range = editor.getVisibleRanges()[0]
  if (range && (!line || line < range.startLineNumber || line > range.endLineNumber))
    return range.startLineNumber
  return line ?? 1
}

export function restoreReadingLine(editor: editor.IStandaloneCodeEditor, line: number) {
  if (monacoReadingLine(editor) === line)
    return
  editor.revealLineNearTop(line)
  if (editor.getPosition()?.lineNumber !== line)
    editor.setPosition({ lineNumber: line, column: 1 })
}
