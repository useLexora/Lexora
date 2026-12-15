import type { DesktopChatComposerProps } from './typing'
import { shallowRef, watch } from 'vue'

interface FileCopyRequest {
  files: File[]
  origin: 'clipboard' | 'file'
}

export function useComposerFileCopies(
  props: Pick<DesktopChatComposerProps, 'copyLocalFiles' | 'draftId' | 'editorKey' | 'isSending'>,
  attachFiles: (files: readonly File[], placement: 'panel' | 'both', origin: 'clipboard' | 'file') => void,
) {
  const pendingFileCopy = shallowRef<FileCopyRequest | null>(null)
  watch(() => [props.copyLocalFiles, props.draftId, props.editorKey, props.isSending], () => {
    pendingFileCopy.value = null
  }, { flush: 'sync' })

  function captureFileTransfer(event: ClipboardEvent | DragEvent) {
    if (!props.copyLocalFiles)
      return
    const pasted = 'clipboardData' in event
    const data = pasted ? event.clipboardData : event.dataTransfer
    if (!data)
      return
    const files = Array.from(data.files)
    if (!files.length && !data.types?.includes('Files') && !/^file:/im.test(data.getData('text/uri-list')))
      return
    event.preventDefault()
    event.stopPropagation()
    if (props.isSending)
      return
    const directory = Array.from(data.items ?? []).some(item => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)
    pendingFileCopy.value = { files: directory ? [] : files, origin: pasted ? 'clipboard' : 'file' }
  }

  function confirmFileCopy() {
    const request = pendingFileCopy.value
    pendingFileCopy.value = null
    if (!request?.files.length || !props.copyLocalFiles || props.isSending)
      return
    attachFiles(request.files, request.origin === 'clipboard' ? 'both' : 'panel', request.origin)
  }

  return { pendingFileCopy, captureFileTransfer, confirmFileCopy }
}
