import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { SpaceFileMutation, SpaceFileOperation, SpaceFilesChange, SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { Ref } from 'vue'
import type { ExplorerNode } from '@/shared/ui/explorer/treeCollection'
import { onScopeDispose, shallowReactive, shallowRef, watch } from 'vue'
import { bindingKey, createDirectoryReader, parentPath } from './workspaceDirectoryPages'

type DirectoryApi = Pick<LocalChatApi['spaces'], 'listDirectory' | 'revalidateDirectories' | 'onFilesChanged' | 'fileHistory'>
type Binding = Omit<SpaceFileTarget, 'path'>
const CHECK_AFTER_MS = 30_000
const MAX_CHECK = 128
const MAX_IDLE_DIRECTORIES = 32
const MAX_IDLE_ENTRIES = 4096

interface Directory {
  path: string
  nodes?: ExplorerNode[]
  version?: string
  checkedAt: number
  hiddenAt: number
  complete: boolean
  dirty: boolean
  failed: boolean
  pending?: Promise<void>
  checking: boolean
  users: number
}

function sameNodes(previous: ExplorerNode[] | undefined, nodes: ExplorerNode[]) {
  return previous?.length === nodes.length && previous.every((node, index) => {
    const next = nodes[index]!
    return node.key === next.key && node.label === next.label && node.kind === next.kind && node.disabled === next.disabled
  })
}

function createBinding(api: DirectoryApi, binding: Binding, ready: Readonly<Ref<boolean>>, readPages: ReturnType<typeof createDirectoryReader>, visibilityChanged: (visible: boolean) => void) {
  let owners = 0
  const entries = shallowReactive(new Map<string, Directory>())
  const idle = new Map<string, number>()
  const checks = new Set<Directory>()
  const replaced = new Set<Directory>()
  let idleEntries = 0
  const history = shallowReactive({ operations: [] as SpaceFileOperation[], failed: false })
  let historyDirty = true
  let historyPending: Promise<void> | undefined
  let lastOperation = ''
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function visible() {
    return !!entries.get('')?.users
  }

  function readHistory() {
    if (!ready.value || !visible() || !entries.get('')?.complete || !historyDirty || historyPending)
      return historyPending
    const start = generation
    historyDirty = false
    historyPending = api.fileHistory({ ...binding, path: '' }).then((result) => {
      if (start === generation && !historyDirty) {
        history.operations = result.filter(operation => operation.status === 'needs-recovery')
        history.failed = false
      }
    }).catch(() => {
      if (start === generation)
        history.failed = true
    }).finally(() => {
      if (start !== generation)
        return
      historyPending = undefined
      if (historyDirty && !timer)
        void readHistory()
    })
    return historyPending
  }

  function markReplaced(paths: string[]) {
    const roots = new Set(paths)
    for (const entry of entries.values()) {
      let path = entry.path
      while (path && !roots.has(path)) path = parentPath(path)
      if (!path)
        continue
      if (entry.users) {
        entry.dirty = true
        entry.failed = false
        replaced.add(entry)
      }
      else {
        removeIdle(entry.path)
        entries.delete(entry.path)
      }
    }
  }

  function read(entry: Directory) {
    if (entry.pending || !entry.users || !ready.value)
      return entry.pending
    // A replaced folder may now be gone or inaccessible. Wait for its parent before following the old path.
    if (replaced.has(entry)) {
      const parent = entries.get(parentPath(entry.path))
      if (!parent?.complete || parent.dirty || parent.pending || parent.failed || !parent.nodes?.some(node => node.key === entry.path && node.kind === 'directory' && !node.disabled))
        return
    }
    const start = generation
    const live = () => generation === start && entries.get(entry.path) === entry
    entry.dirty = false
    entry.failed = false
    entry.checking = false
    entry.pending = readPages({
      list: cursor => api.listDirectory({ ...binding, path: entry.path, cursor }),
      current: () => live() && !!entry.users && !entry.dirty,
      firstPage: entry.complete ? undefined : nodes => entry.nodes = nodes,
    }).then((result) => {
      if (!live() || entry.dirty)
        return
      if (!result || !entry.users) {
        entry.dirty = true
        return
      }
      if (!sameNodes(entry.nodes, result.nodes)) {
        if (entry.nodes?.length) {
          const liveDirectories = new Set(result.nodes.filter(node => node.kind === 'directory' && !node.disabled).map(node => node.key))
          const removed = entry.nodes.filter(node => node.kind === 'directory' && !liveDirectories.has(node.key))
          if (removed.length)
            markReplaced(removed.map(node => node.key))
        }
        entry.nodes = result.nodes
      }
      replaced.delete(entry)
      entry.version = result.version
      entry.checkedAt = Date.now()
      entry.complete = true
      if (!entry.path)
        void readHistory()
    }).catch(() => {
      if (live() && !entry.dirty)
        entry.failed = true
    }).finally(() => {
      if (!live())
        return
      if (!entry.complete)
        entry.nodes = undefined
      entry.pending = undefined
      // A notification may arrive after listing began, including during the last page.
      if (entry.dirty && !timer)
        void read(entry)
      if (!entry.dirty && !entry.failed) {
        for (const child of replaced) {
          if (child.dirty && parentPath(child.path) === entry.path)
            void read(child)
        }
      }
    })
    return entry.pending
  }

  function flush() {
    timer = undefined
    if (!visible() || !ready.value)
      return
    for (const entry of entries.values()) {
      if (entry.dirty && entry.users)
        void read(entry)
    }
    void readHistory()
  }

  function invalidate(directories: string[] | undefined, recovery: boolean) {
    for (const path of directories ?? entries.keys()) {
      const entry = entries.get(path)
      if (entry) {
        entry.dirty = true
        if (!entry.complete)
          entry.nodes = undefined
      }
    }
    if (recovery)
      historyDirty = true
    if (visible() && ready.value && !timer)
      timer = setTimeout(flush, 200)
  }

  function change(event: SpaceFilesChange) {
    if (event.kind !== 'changed')
      return
    const unknown = !event.directories && !event.paths
    if (event.operationId)
      lastOperation = event.operationId
    const recovery = unknown || !!event.operationId
    if (event.directories && event.paths)
      markReplaced(event.paths)
    if (unknown || event.directories || recovery)
      invalidate(unknown ? undefined : event.directories ?? [], recovery)
  }

  function mutation(operationId: string, paths: string[]) {
    if (lastOperation !== operationId) {
      if (paths.length)
        markReplaced(paths)
      invalidate(paths.map(parentPath), true)
    }
  }

  async function validate(batch: Directory[]) {
    const start = generation
    const directories = batch.map(entry => ({ path: entry.path, version: entry.version! }))
    let changed: Set<string> | undefined
    try {
      changed = new Set((await api.revalidateDirectories({ ...binding, directories })).changed)
    }
    catch {
      // No evidence of freshness: fall back to a silent listing for the current demand.
    }
    if (start !== generation)
      return
    for (const entry of batch) {
      if (!entry.checking || entries.get(entry.path) !== entry)
        continue
      entry.checking = false
      if (entry.dirty)
        continue
      if (!changed || changed.has(entry.path)) {
        entry.dirty = true
        void read(entry)
      }
      else {
        entry.checkedAt = Date.now()
      }
    }
  }

  function validateQueued() {
    const batch: Directory[] = []
    for (const entry of checks) {
      if (entry.users && entry.checking && !entry.dirty && entries.get(entry.path) === entry)
        batch.push(entry)
      else
        entry.checking = false
    }
    checks.clear()
    for (let i = 0; i < batch.length; i += MAX_CHECK)
      void validate(batch.slice(i, i + MAX_CHECK))
  }

  function check(leftAt?: number, candidates: Iterable<Directory> = entries.values()) {
    if (!visible() || !ready.value)
      return
    const now = Date.now()
    for (const entry of candidates) {
      if (!entry.users || entry.pending || entry.checking || entry.dirty)
        continue
      const awaySince = leftAt ?? entry.hiddenAt
      if (!entry.failed && entry.checkedAt !== -Infinity && now - Math.max(entry.checkedAt, awaySince) < CHECK_AFTER_MS)
        continue
      if (entry.failed || !entry.version) {
        void read(entry)
      }
      else {
        entry.checking = true
        if (!checks.size)
          queueMicrotask(validateQueued)
        checks.add(entry)
      }
    }
    if (history.failed && !historyPending) {
      historyDirty = true
      void readHistory()
    }
  }

  function reset() {
    generation++
    checks.clear()
    clearTimeout(timer)
    timer = undefined
    historyDirty = true
    historyPending = undefined
    for (const entry of entries.values()) {
      entry.checking = false
      entry.checkedAt = -Infinity
      if (entry.pending || !entry.complete)
        entry.dirty = true
      if (!entry.complete)
        entry.nodes = undefined
      entry.pending = undefined
    }
  }

  function removeIdle(path: string) {
    idleEntries -= idle.get(path) ?? 0
    idle.delete(path)
  }

  function hide(entry: Directory) {
    if (--entry.users)
      return
    entry.hiddenAt = Date.now()
    if (!entry.path)
      return
    if (replaced.delete(entry)) {
      entries.delete(entry.path)
      return
    }
    const size = entry.nodes?.length ?? 0
    idle.set(entry.path, size)
    idleEntries += size
    while (idle.size > MAX_IDLE_DIRECTORIES || idleEntries > MAX_IDLE_ENTRIES) {
      const oldest = idle.keys().next().value!
      removeIdle(oldest)
      entries.delete(oldest)
    }
  }

  function acquire(release: () => void) {
    owners++
    let demand = new Set<string>()
    const feedback = shallowReactive(new Set<string>())

    function request(paths: readonly string[]) {
      const wasVisible = visible()
      const next = new Set(paths)
      for (const path of demand) {
        if (!next.has(path))
          hide(entries.get(path)!)
      }
      const added: Directory[] = []
      for (const path of next) {
        if (demand.has(path))
          continue
        let entry = entries.get(path)
        if (!entry) {
          entry = shallowReactive<Directory>({ path, users: 0, complete: false, dirty: true, checkedAt: -Infinity, hiddenAt: -Infinity, failed: false, checking: false })
          entries.set(path, entry)
        }
        if (entry.users++ === 0) {
          removeIdle(path)
          added.push(entry)
          if (entry.dirty)
            void read(entry)
        }
      }
      demand = next
      if (wasVisible !== visible()) {
        visibilityChanged(!wasVisible)
        if (wasVisible) {
          clearTimeout(timer)
          timer = undefined
        }
        else {
          void readHistory()
        }
      }
      if (added.length)
        check(undefined, added)
    }

    async function refresh() {
      historyDirty = true
      await Promise.all([readHistory(), ...Array.from(demand, async (path) => {
        feedback.add(path)
        await read(entries.get(path)!)
        feedback.delete(path)
      })])
    }

    function dispose() {
      request([])
      if (!--owners) {
        reset()
        entries.clear()
        release()
      }
    }

    return { entry: (path: string) => entries.get(path), feedback, history, retryHistory: () => invalidate([], true), request, refresh, dispose }
  }

  return { acquire, change, mutation, reset, check, flush }
}

export function useWorkspaceDirectories(api: DirectoryApi, ready: Readonly<Ref<boolean>>) {
  const bindings = new Map<string, ReturnType<typeof createBinding>>()
  const visible = shallowRef(0)
  let reader = createDirectoryReader()
  let stop: (() => void) | undefined

  function acquire({ spaceId, directoryId, revision }: SpaceFileTarget) {
    stop ??= api.onFilesChanged((event) => {
      const key = bindingKey({ ...event, revision: event.directoryRevision })
      bindings.get(key)?.change(event)
    })
    const binding = { spaceId, directoryId, revision }
    const key = bindingKey(binding)
    let source = bindings.get(key)
    if (!source) {
      source = createBinding(api, binding, ready, request => reader(request), active => visible.value += active ? 1 : -1)
      bindings.set(key, source)
    }
    return source.acquire(() => {
      bindings.delete(key)
      if (!bindings.size) {
        stop?.()
        stop = undefined
      }
    })
  }

  function mutation(input: SpaceFileMutation) {
    const { action, operationId } = input
    const source = bindings.get(bindingKey(input))
    if (action.kind === 'move' || action.kind === 'copy') {
      bindings.get(bindingKey(action.destination))?.mutation(operationId, [action.destination.path])
      source?.mutation(operationId, action.kind === 'move' ? [input.path] : [])
    }
    else {
      source?.mutation(operationId, action.kind === 'rename' ? [input.path, action.destination] : [input.path])
    }
  }

  function check(leftAt: number) {
    for (const source of bindings.values())
      source.check(leftAt)
  }

  watch(ready, (active) => {
    if (!active)
      reader = createDirectoryReader()
    for (const source of bindings.values()) {
      if (active) {
        source.flush()
        source.check()
      }
      else {
        source.reset()
      }
    }
  }, { flush: 'sync' })
  onScopeDispose(() => {
    stop?.()
    stop = undefined
    for (const source of bindings.values()) source.reset()
    bindings.clear()
  })
  return { acquire, check, visible, mutation }
}

export type WorkspaceDirectories = ReturnType<typeof useWorkspaceDirectories>
