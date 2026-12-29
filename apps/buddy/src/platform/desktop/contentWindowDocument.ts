import type { ContentWindowKind } from '@buddy-electron/shared/desktopApi'
import { mirrorContentWindow } from './styleMirror'

export function prepareWindowDocument(child: Window, title: string, kind?: ContentWindowKind) {
  const doc = child.document
  if (doc.URL !== 'about:blank')
    throw new Error('CONTENT_WINDOW_UNAVAILABLE')
  child.opener = null
  child.name = ''
  doc.open()
  const frameSource = kind === 'context' ? 'lexora-extension:' : '\'none\''
  doc.write(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src ${frameSource}; form-action 'none'; base-uri 'none'"><meta charset="utf-8"></head><body></body></html>`)
  doc.close()
  doc.title = title
  const shell = doc.createElement('div')
  shell.id = 'app'
  shell.className = 'buddy-app'
  doc.body.append(shell)
  return { shell, dispose: mirrorContentWindow(document, shell) }
}

export function prepareContentWindow(child: Window, kind: ContentWindowKind, id: string, title: string) {
  const { shell, dispose } = prepareWindowDocument(child, title, kind)
  const doc = shell.ownerDocument
  shell.dataset.contentWindow = kind
  shell.dataset.contentWindowId = id
  const root = doc.createElement('div')
  root.className = 'flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-1 border-solid border-border bg-canvas text-fg'
  const overlay = doc.createElement('div')
  overlay.dataset.contentWindowOverlays = ''
  shell.append(root, overlay)
  return { root, overlay, dispose }
}
