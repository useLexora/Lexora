import type { DirectorySearchIndex } from './DirectorySearchIndex'
import type { DirectoryGrant } from './resolveGrantedPath'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { DirectorySnapshot } from './DirectorySearchIndex'
import { resolveGrantedEntry, resolveGrantedPath } from './resolveGrantedPath'

const MAX_SEARCH_RESULTS = 50
const RANKED_CANDIDATES = MAX_SEARCH_RESULTS + 16

export interface DirectorySearchEntry {
  kind: 'directory' | 'file'
  name: string
  path: string
  relativePath: string
  sizeBytes: number
}

export function parseDirectorySearch(query: string, root: string): { path: string, term: string } {
  const hasPath = query.includes('/') || (sep === '\\' && query.includes('\\'))
  const trailing = query.endsWith('/') || query.endsWith(sep)
  return {
    path: hasPath ? resolve(root, trailing ? query : dirname(query)) : root,
    term: hasPath ? trailing ? '' : basename(query) : query,
  }
}

interface DirectorySearchOptions {
  index: DirectorySearchIndex
  revision?: number
  continuation?: boolean
  entryKind?: DirectorySearchEntry['kind']
  isCurrent: () => boolean
  signal?: AbortSignal
}

interface DirectorySearchResult {
  canonicalPath: string
  entries: DirectorySearchEntry[]
  hasMore: boolean
  scan?: 'scanning' | 'limited'
}

export async function searchDirectoryEntries(grant: DirectoryGrant, path: string, term: string, deepSearch: boolean, options?: DirectorySearchOptions): Promise<DirectorySearchResult> {
  if (await realpath(grant.root) !== grant.canonicalRoot)
    throw new Error('Directory identity changed')
  const start = (await resolveGrantedPath([grant], path, 'existing')).canonicalPath
  const sensitive = createSensitivePathMatcher()
  if (sensitive.matches(path) || sensitive.matches(start))
    throw new Error('Directory is not available')

  const recursive = Boolean(deepSearch && term)
  const key = term.toLowerCase()
  let snapshot: DirectorySnapshot
  let matches: Match[] | undefined
  if (options) {
    const metadata = await stat(start, { bigint: true })
    if (!options.isCurrent())
      throw new Error('Directory is no longer available')
    const identity = [metadata.dev, metadata.ino, metadata.mtimeNs, metadata.ctimeNs, options.revision].join(':')
    snapshot = options.index.get(grant, start, identity, recursive)
    if (recursive && snapshot.state === 'complete' && !options.continuation && Date.now() - snapshot.started > 2_000) {
      matches = rank(snapshot, key, true, options.entryKind)
      if (!matches.length) {
        snapshot = options.index.get(grant, start, identity, recursive, true)
        matches = undefined
      }
    }
  }
  else {
    snapshot = new DirectorySnapshot(grant, start, recursive)
  }
  if (snapshot.state === 'scanning') {
    if (recursive && options)
      await Promise.race([snapshot.first, delay(40)])
    else
      await snapshot.done
  }
  options?.signal?.throwIfAborted()
  if (snapshot.state === 'failed')
    throw new Error('Directory search failed')
  const scan = snapshot.state === 'complete' ? undefined : snapshot.state
  matches ??= rank(snapshot, key, recursive, options?.entryKind)
  async function validate({ relativePath, name }: Match): Promise<DirectorySearchEntry | null> {
    const candidate = join(start, relativePath)
    if (sensitive.matches(candidate))
      return null
    try {
      const { target } = await resolveGrantedEntry([grant], candidate, 'existing')
      if (sensitive.matches(target.canonicalPath))
        return null
      const kind = target.isDirectory ? 'directory' : 'file'
      if (options?.entryKind && options.entryKind !== kind)
        return null
      return { name, path: target.canonicalPath, kind, relativePath, sizeBytes: target.sizeBytes }
    }
    catch { return null }
  }
  const entries: DirectorySearchEntry[] = []
  for (let offset = 0; offset < matches.length && entries.length < MAX_SEARCH_RESULTS;) {
    options?.signal?.throwIfAborted()
    const batch = matches.slice(offset, offset + MAX_SEARCH_RESULTS - entries.length)
    const candidates = await Promise.all(batch.map(validate))
    entries.push(...candidates.filter(entry => entry !== null))
    offset += batch.length
  }
  return { canonicalPath: start, entries, hasMore: matches.length > MAX_SEARCH_RESULTS && entries.length === MAX_SEARCH_RESULTS, scan }
}

interface Match {
  name: string
  relativePath: string
  directory: boolean
  score: number
  depth: number
}

function compare(a: Match, b: Match) {
  return b.score - a.score || a.depth - b.depth || Number(b.directory) - Number(a.directory)
    || a.name.localeCompare(b.name) || a.relativePath.localeCompare(b.relativePath)
}

function rank(snapshot: DirectorySnapshot, term: string, recursive: boolean, entryKind?: DirectorySearchEntry['kind']) {
  const directory = entryKind === undefined ? undefined : entryKind === 'directory'
  const best: Match[] = []
  for (const folder of snapshot.folders.values()) {
    const fuzzy = recursive && (best[RANKED_CANDIDATES - 1]?.score ?? 0) < 5
    const pathMatch = fuzzy && folder.key.includes(term)
    for (const entry of folder.children) {
      if (directory !== undefined && entry.directory !== directory)
        continue
      const score = nameScore(entry.name, entry.key, term, fuzzy) || Number(pathMatch)
      if (!score)
        continue
      const last = best[RANKED_CANDIDATES - 1]
      if (last && (score < last.score || (score === last.score && folder.depth > last.depth)))
        continue
      const match = { name: entry.name, relativePath: folder.path + entry.name, directory: entry.directory, score, depth: folder.depth }
      if (last && compare(match, last) >= 0)
        continue
      const position = best.findIndex(item => compare(match, item) < 0)
      best.splice(position < 0 ? best.length : position, 0, match)
      if (best.length > RANKED_CANDIDATES)
        best.pop()
    }
  }
  return best
}

function nameScore(name: string, key: string, term: string, fuzzy: boolean) {
  if (!term || key === term)
    return 7
  if (key.startsWith(term))
    return 6
  if (key.includes(term))
    return 5
  if (!fuzzy || term.length < 2 || term.length > key.length)
    return 0

  let from = 0
  for (let i = 0; i < term.length; i++) {
    const index = key.indexOf(term[i]!, from)
    if (index < 0)
      return 0
    from = index + 1
  }
  if (key[0] === term[0]) {
    let initial = 1
    for (let i = 1; i < name.length && initial < term.length; i++) {
      if (name[i] !== key[i] || '-_. '.includes(name[i - 1]!)) {
        if (key[i] !== term[initial])
          break
        initial++
      }
    }
    if (initial === term.length)
      return 4
    return 3
  }
  return 2
}
