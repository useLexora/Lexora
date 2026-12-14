import { mirrorContentWindow } from './styleMirror'

// about:blank inherits index.html's CSP. Both documents pin this exact script.
// postMessage must run in the parent window of the sandboxed plugin iframe.
const bridge = `Object.defineProperty(document,'postExtensionMessage',{value(frame,message){if(frame.ownerDocument===document&&frame.isConnected&&frame.matches('iframe[data-extension-view]')&&message.channel==='lexora-extension')frame.contentWindow?.postMessage(message,'*')}})`
const bridgeHash = 'sha256-VxKBHR5qs+Hds+7P0thr8UtSAyrHt3tuuWL4sepfKfc='

export function prepareWindowDocument(child: Window, title: string, kind?: 'context' | 'task') {
  const doc = child.document
  if (doc.URL !== 'about:blank')
    throw new Error('CONTENT_WINDOW_UNAVAILABLE')
  child.opener = null
  child.name = ''
  doc.open()
  const frameSource = kind === 'context' ? 'lexora-extension:' : '\'none\''
  const scriptSource = kind === 'context' ? `'${bridgeHash}'` : '\'none\''
  const script = kind === 'context' ? `<script>${bridge}</script>` : ''
  doc.write(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src ${scriptSource}; object-src 'none'; frame-src ${frameSource}; form-action 'none'; base-uri 'none'"><meta charset="utf-8"></head><body>${script}</body></html>`)
  doc.close()
  doc.title = title
  const shell = doc.createElement('div')
  shell.id = 'app'
  shell.className = 'buddy-app'
  doc.body.append(shell)
  return { shell, dispose: mirrorContentWindow(document, shell) }
}

export function prepareContentWindow(child: Window, kind: 'context' | 'task', id: string, title: string) {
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
