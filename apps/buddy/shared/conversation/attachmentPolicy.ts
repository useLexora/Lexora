import { BUDDY_MEDIA_EXTENSIONS, isAttachmentImageMimeType, isDocumentMimeType } from './attachmentFormats'

export const BUDDY_ATTACHMENT_COUNT_LIMIT = 16
export const BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT = 32 * 1024 * 1024
export const BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT = 1024 * 1024
export const BUDDY_TEXT_ATTACHMENT_MIME_TYPES: readonly string[] = ['application/json', 'application/toml', 'application/xml', 'application/yaml', 'image/svg+xml']

export function isTextAttachmentMimeType(mimeType: string): boolean {
  return mimeType.startsWith('text/') || BUDDY_TEXT_ATTACHMENT_MIME_TYPES.includes(mimeType)
}

export const BUDDY_IMAGE_ATTACHMENT_EXTENSIONS = [
  'gif',
  'jpeg',
  'jpg',
  'png',
  'webp',
] as const

export const BUDDY_TEXT_ATTACHMENT_EXTENSIONS = [
  'bash',
  'c',
  'cjs',
  'conf',
  'cpp',
  'cs',
  'css',
  'csv',
  'go',
  'graphql',
  'h',
  'hpp',
  'html',
  'ini',
  'java',
  'js',
  'json',
  'jsonc',
  'jsx',
  'kt',
  'log',
  'md',
  'mjs',
  'py',
  'rs',
  'rst',
  'scss',
  'sh',
  'sql',
  'swift',
  'toml',
  'ts',
  'tsx',
  'tsv',
  'txt',
  'vue',
  'xml',
  'yaml',
  'yml',
  'zsh',
] as const

export const BUDDY_ATTACHMENT_DIALOG_EXTENSIONS = [
  'pdf',
  ...Object.keys(BUDDY_MEDIA_EXTENSIONS).map(extension => extension.slice(1)),
  ...BUDDY_IMAGE_ATTACHMENT_EXTENSIONS,
  ...BUDDY_TEXT_ATTACHMENT_EXTENSIONS,
]

export interface BuddyAttachmentUpload {
  nameSource?: 'file' | 'clipboard'
  sourcePath?: string
  bytes: Uint8Array
  mimeType: string
  name: string
}

export function getAttachmentKind(mimeType: string): 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'binary' {
  if (mimeType === 'application/pdf')
    return 'pdf'
  if (isAttachmentImageMimeType(mimeType))
    return 'image'
  if (isDocumentMimeType(mimeType))
    return mimeType.startsWith('audio/') ? 'audio' : 'video'
  return isTextAttachmentMimeType(mimeType) ? 'text' : 'binary'
}
