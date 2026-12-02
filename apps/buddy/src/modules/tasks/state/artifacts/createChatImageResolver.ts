import type { TaskFile, TaskFileLink } from '@buddy-shared/files/taskFileApi'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { readInlineArtifactImageId } from '@buddy-shared/artifacts/inlineArtifactImage'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { isImageMimeType } from '@buddy-shared/files/fileMimeTypes'
import { taskFileMediaUrl } from '@buddy-shared/files/mediaPreview'

export function createChatImageResolver(conversationId: string | null, resolve: (link: TaskFileLink) => Promise<TaskFile>, branchId?: string): MarkdownImageResolver {
  return async (src) => {
    const artifactId = readInlineArtifactImageId(src)
    if (artifactId) {
      if (!conversationId || !branchId)
        return { kind: 'unavailable' }
      const query = new URLSearchParams({ conversationId, branchId, artifactId })
      return { kind: 'local', src: `lexora-artifact://inline-image/?${query}` }
    }
    if (src.startsWith('//') || localFileLinkPath(src) === null)
      return { kind: 'default' }
    if (!conversationId)
      return { kind: 'unavailable' }
    const file = await resolve({ conversationId, href: src })
    return file.kind === 'file' && isImageMimeType(file.mimeType)
      ? { kind: 'local', src: taskFileMediaUrl(file.target) }
      : { kind: 'unavailable' }
  }
}
