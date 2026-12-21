import type { DesktopChatComposerProps } from './typing'

export function useComposerFileTransfer(
  props: Pick<DesktopChatComposerProps, 'isLinuxWorkspace' | 'isSending'>,
  attachFiles: (files: readonly File[], placement: 'panel' | 'both', origin: 'clipboard' | 'file') => void,
) {
  function captureFileTransfer(event: ClipboardEvent | DragEvent) {
    const pasted = 'clipboardData' in event
    if (pasted && !props.isLinuxWorkspace)
      return
    const data = pasted ? event.clipboardData : event.dataTransfer
    if (!data)
      return
    const files = Array.from(data.files)
    if (!files.length && !(props.isLinuxWorkspace && (data.types?.includes('Files') || /^file:/im.test(data.getData('text/uri-list')))))
      return
    event.preventDefault()
    event.stopPropagation()
    if (props.isSending)
      return
    const invalid = props.isLinuxWorkspace && hasInvalidFileItems(data, files.length)
    attachFiles(invalid ? [] : files, pasted ? 'both' : 'panel', pasted ? 'clipboard' : 'file')
  }

  return { captureFileTransfer }
}

function hasInvalidFileItems(data: DataTransfer, fileCount: number) {
  const items = Array.from(data.items ?? []).filter(item => item.kind === 'file')
  return (items.length > 0 && items.length !== fileCount)
    || items.some(item => item.webkitGetAsEntry?.()?.isDirectory || item.getAsFile?.() === null)
}
