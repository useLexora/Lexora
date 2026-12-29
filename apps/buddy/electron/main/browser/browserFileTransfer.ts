import type { BrowserFileTransfer, BrowserUploadFile } from '../../../shared/browser/browserFileTransfer'
import type { BrowserDebugger } from './BrowserDebugger'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import { Buffer } from 'node:buffer'
import { basename } from 'node:path'
import { inferFileMimeType } from '../../../shared/files/fileMimeTypes'
import { cdpIsolatedWorldSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'

const FILE_INPUT = `function(origin, count, files) {
  if (window !== top || location.origin !== origin || self.origin !== origin
    || !(this instanceof HTMLInputElement) || this.type !== 'file'
    || this.ownerDocument !== document || !this.isConnected || this.webkitdirectory
    || (!this.multiple && count > 1) || this.matches(':disabled') || this.readOnly
    || this.closest('[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]')
    || !this.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
    return false
  const rect = this.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2 || document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== this)
    return false
  if (files !== null) {
    const transfer = new DataTransfer()
    for (const file of files) {
      const bytes = Uint8Array.fromBase64(file.base64)
      transfer.items.add(new File([bytes], file.name, { type: file.mimeType }))
    }
    this.files = transfer.files
    if (this.files.length !== count)
      return false
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    this.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return true
}`

export function browserUploadFiles(
  paths: readonly string[],
  transfer: Extract<BrowserFileTransfer, { kind: 'upload' }>,
  bytes?: Uint8Array,
): BrowserUploadFile[] {
  if (!bytes || paths.length !== transfer.files.length
    || transfer.files.some(({ name }, index) => name !== basename(paths[index]!))
    || transfer.files.reduce((size, file) => size + file.size, 0) !== bytes.byteLength) {
    throw new BrowserHostError('BROWSER_PERMISSION_DENIED', 'File selection is unavailable')
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  return transfer.files.map(({ name, size }) => {
    const base64 = buffer.toString('base64', offset, offset + size)
    offset += size
    return { name, base64, mimeType: inferFileMimeType(name) }
  })
}

export async function uploadBrowserFiles(
  connection: BrowserDebugger,
  target: SemanticBrowserTarget,
  files: BrowserUploadFile[],
  origin: string,
  assertCurrent: () => void,
  onDispatch: () => void,
): Promise<void> {
  const { executionContextId } = cdpIsolatedWorldSchema.parse(
    await connection.sendCommand('Page.createIsolatedWorld', {
      frameId: target.frameId,
      worldName: 'lexora-browser-upload',
    }),
  )
  const backendNodeId = target.backendDOMNodeId
  const { object: { objectId } } = cdpResolveNodeSchema.parse(
    await connection.sendCommand('DOM.resolveNode', { backendNodeId, executionContextId }),
  )
  const checkAndSet = async (upload: boolean) => {
    assertCurrent()
    if (upload)
      onDispatch()
    const result = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: FILE_INPUT,
      arguments: [{ value: origin }, { value: files.length }, { value: upload ? files : null }],
      returnByValue: true,
      silent: true,
    }))
    if (result.exceptionDetails || result.result.value !== true)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'File input is unavailable', 'INVALID_TARGET')
  }
  try {
    assertCurrent()
    await connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId })
    await checkAndSet(false)
    await checkAndSet(true)
  }
  finally {
    await connection.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
  }
}
