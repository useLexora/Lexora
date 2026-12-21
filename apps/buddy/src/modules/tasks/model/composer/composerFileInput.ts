import type { BuddyUserMessageResourceSnapshot } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyComposerResource, BuddyComposerSourceOrigin } from '@buddy-shared/conversation/composerResource'
import type { InputResourceView } from '../materials/inputMaterialView'
import { BUDDY_MEDIA_EXTENSIONS, BUDDY_MEDIA_FILE_BYTES_LIMIT, normalizeAttachmentMimeType } from '@buddy-shared/conversation/attachmentFormats'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_EXTENSIONS, getAttachmentKind } from '@buddy-shared/conversation/attachmentPolicy'
import { localResourcePathSchema } from '@buddy-shared/conversation/localResource'
import { resolveMessageResourcePreviewUrl } from '../attachments/chatAttachmentView'

const textExtensions = new Set<string>(BUDDY_TEXT_ATTACHMENT_EXTENSIONS)

export function composerFileKind(file: File) {
  const dot = file.name.lastIndexOf('.')
  const extension = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  if (textExtensions.has(extension))
    return 'text'
  if (extension === 'pdf')
    return 'pdf'
  const mediaType = BUDDY_MEDIA_EXTENSIONS[`.${extension}` as keyof typeof BUDDY_MEDIA_EXTENSIONS]
  return getAttachmentKind(mediaType ?? normalizeAttachmentMimeType(file.type))
}

export function exceedsSnapshotLimit(file: File): boolean {
  const kind = composerFileKind(file)
  if (kind === 'text')
    return file.size > BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT
  if (kind === 'audio' || kind === 'video')
    return file.size > BUDDY_MEDIA_FILE_BYTES_LIMIT
  return file.size > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT
}

export type ComposerInputResource = Pick<BuddyComposerResource, 'kind' | 'mimeType' | 'resourceId' | 'localReference' | 'sourcePath'> & {
  attachmentId?: string
  source?: BuddyComposerSourceOrigin
  state?: BuddyComposerResource['state']
}

export function workspaceReferenceOf(resource: ComposerInputResource) {
  return resource.source && 'workspaceReference' in resource.source ? resource.source.workspaceReference : undefined
}

export function localReferenceOf(resource: ComposerInputResource) {
  return resource.localReference ?? (resource.source && 'localReference' in resource.source ? resource.source.localReference : undefined)
}

export function isInvalidDesktopReference(resource: ComposerInputResource): boolean {
  if (workspaceReferenceOf(resource))
    return false
  if (resource.kind === 'directory')
    return true
  const reference = localReferenceOf(resource)
  if (reference)
    return reference.kind !== 'file' || !localResourcePathSchema.safeParse(reference.path).success
  if (!resource.sourcePath || resource.attachmentId || (resource.source && 'attachmentId' in resource.source))
    return false
  return resource.state !== 'importing' && resource.state !== 'failed'
}

export function messageReferenceView(snapshot: BuddyUserMessageResourceSnapshot, conversationId?: string): InputResourceView | undefined {
  const reference = snapshot.workspaceReference ?? snapshot.localReference
  if (!reference)
    return undefined
  return {
    resource: { ...reference, path: snapshot.desktopVersion ? undefined : reference.path, state: 'ready' },
    previewUrl: conversationId && !snapshot.desktopVersion ? resolveMessageResourcePreviewUrl(reference, conversationId) : null,
  }
}
