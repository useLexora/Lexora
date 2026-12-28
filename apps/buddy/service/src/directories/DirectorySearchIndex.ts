import type { DirectoryGrant } from './resolveGrantedPath'
import { sep } from 'node:path'
import { discoverDirectory } from './directoryDiscovery'

const MAX_INDEX_CHARACTERS = 48 * 1024 * 1024
const MAX_INDEX_ENTRIES = 500_000
const INDEX_LIFETIME_MS = 30_000
const MAX_INDEXES = 3

interface IndexedName {
  name: string
  key: string
  directory: boolean
}

interface Folder {
  path: string
  key: string
  depth: number
  children: IndexedName[]
}

export class DirectorySnapshot {
  readonly folders = new Map<string, Folder>()
  readonly controller = new AbortController()
  readonly started = Date.now()
  readonly done: Promise<void>
  readonly first: Promise<void>
  state: 'scanning' | 'complete' | 'limited' | 'failed' = 'scanning'
  #characters = 0
  #count = 0

  constructor(grant: DirectoryGrant, start: string, recursive: boolean) {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.first = promise
    const { signal } = this.controller
    const timeout = setTimeout(() => this.controller.abort(), 12_000)
    timeout.unref()
    this.done = discoverDirectory(grant, start, recursive, signal, (path, directory) => {
      this.#characters += path.length
      if (++this.#count > MAX_INDEX_ENTRIES || this.#characters > MAX_INDEX_CHARACTERS) {
        this.controller.abort()
        return
      }
      const offset = path.lastIndexOf(sep) + 1
      const parent = path.slice(0, offset)
      let folder = this.folders.get(parent)
      if (!folder) {
        folder = { path: parent, key: parent.toLowerCase(), depth: parent.split(sep).length, children: [] }
        this.folders.set(parent, folder)
      }
      const name = path.slice(offset)
      folder.children.push({ name, key: name.toLowerCase(), directory })
    }, resolve).then(() => {
      this.state = signal.aborted ? 'limited' : 'complete'
    }, () => {
      this.state = signal.aborted ? 'limited' : 'failed'
    }).finally(() => {
      clearTimeout(timeout)
      resolve()
    })
  }
}

interface IndexEntry {
  identity: string
  snapshot: DirectorySnapshot
  expiry: NodeJS.Timeout
  idle?: NodeJS.Timeout
}

export class DirectorySearchIndex {
  readonly #indexes = new Map<string, IndexEntry>()
  #disposed = false

  get(grant: DirectoryGrant, start: string, identity: string, recursive: boolean, refresh = false) {
    if (this.#disposed)
      throw new Error('Directory index is closed')
    const key = JSON.stringify([grant.grantId, grant.canonicalRoot, start, recursive])
    const cached = this.#indexes.get(key)
    if (cached && cached.identity === identity && !refresh && cached.snapshot.state !== 'failed') {
      this.#indexes.delete(key)
      this.#indexes.set(key, cached)
      if (cached.snapshot.state === 'scanning')
        cached.idle?.refresh()
      return cached.snapshot
    }

    this.#remove(key)
    if (this.#indexes.size >= MAX_INDEXES)
      this.#remove(this.#indexes.keys().next().value!)

    const snapshot = new DirectorySnapshot(grant, start, recursive)
    const expiry = setTimeout(() => this.#remove(key), INDEX_LIFETIME_MS).unref()
    const idle = recursive ? setTimeout(() => this.#remove(key), 2_000).unref() : undefined
    if (idle)
      void snapshot.done.then(() => clearTimeout(idle))
    this.#indexes.set(key, { identity, snapshot, expiry, idle })
    return snapshot
  }

  #remove(key: string) {
    const entry = this.#indexes.get(key)
    if (!entry)
      return
    this.#indexes.delete(key)
    clearTimeout(entry.expiry)
    clearTimeout(entry.idle)
    entry.snapshot.controller.abort()
  }

  dispose() {
    this.#disposed = true
    for (const key of this.#indexes.keys())
      this.#remove(key)
  }
}
