import type { LocalSpaceDirectoryPage, SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { ExplorerNode } from '@/shared/ui/explorer/treeCollection'
import { parseLocalChatPublicError, readLocalChatErrorCode } from '@buddy-shared/runtime/localChatError'

interface DirectoryPageSource {
  list: (cursor?: string) => Promise<LocalSpaceDirectoryPage>
  current: () => boolean
  firstPage?: (nodes: ExplorerNode[] | undefined) => void
}

function expired(error: unknown) {
  const code = readLocalChatErrorCode(error) ?? (error instanceof Error ? parseLocalChatPublicError(error.message)?.code ?? error.message : null)
  return code === 'CURSOR_EXPIRED'
}

export function bindingKey({ spaceId, directoryId, revision }: Omit<SpaceFileTarget, 'path'>) {
  return JSON.stringify([spaceId, directoryId, revision])
}

export function parentPath(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

// Keep an entire cursor chain in one slot. Leave room for other users of the engine's eight cursor windows.
export function createDirectoryReader() {
  const waiting: Array<() => void> = []
  let active = 0
  return async (source: DirectoryPageSource) => {
    if (active >= 4)
      await new Promise<void>(resolve => waiting.push(resolve))
    else
      active++
    try {
      return await readDirectoryPages(source)
    }
    finally {
      const next = waiting.shift()
      if (next)
        next()
      else
        active--
    }
  }
}

async function readDirectoryPages(source: DirectoryPageSource) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cursors = new Set<string>()
    const nodes: ExplorerNode[] = []
    let cursor: string | undefined
    let version: string | undefined
    while (source.current()) {
      let page: LocalSpaceDirectoryPage
      try {
        page = await source.list(cursor)
      }
      catch (error) {
        if (cursor && expired(error))
          break
        throw error
      }
      if (!source.current())
        return
      if (cursor && version !== page.version)
        break
      version = page.version
      for (const entry of page.entries)
        nodes.push({ key: entry.path, label: entry.name, kind: entry.kind, disabled: entry.unavailable })
      if (!page.nextCursor)
        return { nodes, version }
      if (!cursor)
        source.firstPage?.(nodes.slice())
      cursor = page.nextCursor
      if (cursors.has(cursor))
        throw new Error('FILE_LIST_CHANGED')
      cursors.add(cursor)
    }
    if (!source.current())
      return
    source.firstPage?.(undefined)
  }
  throw new Error('FILE_LIST_CHANGED')
}
