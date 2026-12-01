import type { TaskFile, TaskFileLink } from '@buddy-shared/files/taskFileApi'
import type { MarkdownImageResolver } from '@/shared/ui/markdown/markdownImage'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { isImageMimeType } from '@buddy-shared/files/fileMimeTypes'
import { taskFileMediaUrl } from '@buddy-shared/files/mediaPreview'

export function createChatImageResolver(conversationId: string | null, resolve: (link: TaskFileLink) => Promise<TaskFile>): MarkdownImageResolver {
  return async (src) => {
    if (src.startsWith('artifact-image:')) {
      const artifactId = /^artifact-image:([\w-]{1,256})$/.exec(src)?.[1]
      if (!conversationId || !artifactId)
        return { kind: 'unavailable' }
      const query = new URLSearchParams({ conversationId, artifactId })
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
