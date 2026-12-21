import { inferFileMimeType, isImageMimeType } from './fileMimeTypes'

const sources = new Map([
  ['lexora-attachment://preview', 'attachment'],
  ['lexora-attachment://local-preview', 'draft'],
  ['lexora-artifact://preview', 'artifact'],
  ['lexora-artifact://inline-image', 'inline'],
  ['lexora-file://media', 'workspace'],
  ['lexora-file://task-media', 'task'],
  ['lexora-file://skill-preview', 'skill'],
] as const)

export function imageOrigin(url: URL) {
  if (url.username || url.password || url.port || (url.hash && url.protocol !== 'https:'))
    return undefined
  if (url.protocol === 'https:')
    return 'remote'
  for (const [key, kind] of sources) {
    if (`${url.protocol}//${url.host}` === key)
      return kind
  }
}

export interface ImagePreviewItem {
  id: string
  src: string
  alt?: string
  name?: string
  mimeType?: string
  origin: NonNullable<ReturnType<typeof imageOrigin>>
}

export function imagePreviewItem(src: string, metadata: { id?: string, name?: string, mimeType?: string } = {}): ImagePreviewItem | undefined {
  const url = URL.parse(src)
  const origin = url && imageOrigin(url)
  if (!url || !origin)
    return undefined
  if (origin === 'remote') {
    let name = url.pathname.split('/').pop() || 'image'
    try {
      name = decodeURIComponent(name)
    }
    catch {}
    return { id: metadata.id ?? src, origin, src, name }
  }
  url.searchParams.delete('v')
  const name = metadata.name ?? url.searchParams.get('path')?.split(/[\\/]/).pop()
  const mimeType = metadata.mimeType ?? inferFileMimeType(name ?? '')
  return { id: metadata.id ?? url.href, origin, src, name, mimeType: isImageMimeType(mimeType) ? mimeType : undefined }
}
