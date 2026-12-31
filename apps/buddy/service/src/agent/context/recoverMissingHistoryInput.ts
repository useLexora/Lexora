import type { AttachmentService } from '../../attachments/AttachmentService'
import type { BuddyInputReferenceV1 } from './BuddyInputReference'
import { lstat } from 'node:fs/promises'
import { AttachmentError } from '../../attachments/AttachmentError'
import { getAttachmentLabels } from '../../attachments/attachmentLabels'
import { validateTotalBytes } from '../../attachments/attachmentMetadata'

// Called only after a missing snapshot error, for one retained historical message.
// An unavailable catalog entry alone is not evidence of absence: it can also mean corruption.
export async function recoverMissingHistoryInput(
  input: BuddyInputReferenceV1,
  attachments: Pick<AttachmentService, 'getInputMetadata'> & Partial<Pick<AttachmentService, 'revalidateHistorySnapshot'>>,
  conversationId: string,
) {
  const native = [...input.images, ...input.documents ?? []]
  const ids = input.attachmentIds ?? native.map(file => file.attachmentId)
  const records = attachments.getInputMetadata(ids, conversationId, null, 'history')
  validateTotalBytes(records.map(record => record.sizeBytes))
  const types = new Map(native.map(file => [file.attachmentId, file.mimeType]))
  const missing = new Set<string>()
  let restored = false
  for (const record of records) {
    if (types.has(record.id) && types.get(record.id) !== record.mimeType)
      throw new AttachmentError('VALIDATION_FAILED')
    try {
      const metadata = await lstat(record.storedPath)
      if (!metadata.isFile() || metadata.size !== record.sizeBytes)
        throw new AttachmentError('ATTACHMENT_INVALID')
      const status = await attachments.revalidateHistorySnapshot?.(record)
      if (status === 'unavailable')
        missing.add(record.id)
      if (status === 'restored')
        restored = true
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
      missing.add(record.id)
    }
  }
  if (!missing.size)
    return restored ? { input } : undefined
  const resourceLabels = input.resourceLabels ?? getAttachmentLabels(records, input.prompt)
  const labels = ids.flatMap((id, index) => missing.has(id) ? [resourceLabels[id] ?? `item ${index + 1}`] : [])
  return {
    input: {
      ...input,
      resourceLabels,
      attachmentIds: ids.filter(id => !missing.has(id)),
      images: input.images.filter(image => !missing.has(image.attachmentId)),
      documents: input.documents?.filter(document => !missing.has(document.attachmentId)),
    },
    notice: `[Historical attachment snapshots unavailable: ${labels.join(', ')}. Use only the supplied content. Do not infer missing details; ask for the missing files if needed.]`,
  }
}
