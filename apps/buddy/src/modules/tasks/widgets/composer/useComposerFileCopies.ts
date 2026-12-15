import type { DesktopChatComposerProps } from './typing'

export function useComposerFileCopies(
  props: Pick<DesktopChatComposerProps, 'copyLocalFiles' | 'isSending'>,
  attachFiles: (files: readonly File[], placement: 'panel' | 'both', origin: 'clipboard' | 'file') => void,
) {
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
    const items = Array.from(data.items ?? []).filter(item => item.kind === 'file')
    const invalid = (items.length > 0 && items.length !== files.length)
      || items.some(item => item.webkitGetAsEntry?.()?.isDirectory || item.getAsFile?.() === null)
    attachFiles(invalid ? [] : files, pasted ? 'both' : 'panel', pasted ? 'clipboard' : 'file')
  }

  return { captureFileTransfer }
}
