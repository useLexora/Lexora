import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { Ref } from 'vue'
import type { ResourceRef } from '@/workbench/common/workbench'
import type { WorkingCopy, WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { shallowReactive, watch, watchEffect } from 'vue'

function affected(paths: Set<string>, path: string) {
  // Rename and delete notifications can name a directory rather than each descendant.
  while (path) {
    if (paths.has(path))
      return true
    const separator = path.lastIndexOf('/')
    if (separator < 0)
      break
    path = path.slice(0, separator)
  }
  return paths.has('')
}

export function watchWorkingCopyFileChanges(options: {
  spaces: Pick<LocalChatApi['spaces'], 'onFilesChanged'>
  copies: WorkingCopyService
  ready: Readonly<Ref<boolean>>
  canReconcile: (resource: ResourceRef) => boolean
  visibleFileIds: () => Set<string>
  onError: (error: unknown) => void
}) {
  const { copies, ready } = options
  const stale = new Set<string>()
  const recovering = shallowReactive(new Set<string>())
  const waiting = new Set<string>()
  const changed = new Map<string, Set<string>>()
  let timer: ReturnType<typeof setTimeout> | undefined

  function refresh(copy: WorkingCopy) {
    if (!ready.value)
      return
    recovering.delete(copy.key)
    stale.delete(copy.key)
    if (copy.blocked || copy.loading || copy.saving) {
      waiting.add(copy.key)
      return
    }
    waiting.delete(copy.key)
    void copies.refresh(copy.resource).catch(options.onError)
  }

  const subscription = copies.onDidChange(({ kind, copy, previous }) => {
    if (kind === 'released') {
      recovering.delete(copy.key)
      waiting.delete(copy.key)
      stale.delete(copy.key)
      return
    }
    if (kind === 'moved' && previous) {
      if (recovering.delete(previous.key))
        recovering.add(copy.key)
      if (waiting.delete(previous.key))
        waiting.add(copy.key)
      if (stale.delete(previous.key))
        stale.add(copy.key)
    }
    if (waiting.has(copy.key) && !copy.blocked && !copy.saving && !copy.loading)
      refresh(copy)
    if (kind === 'edited' && stale.has(copy.key))
      recovering.add(copy.key)
  })

  const stopReady = watch(ready, (connected) => {
    if (!connected) {
      clearTimeout(timer)
      timer = undefined
      changed.clear()
      waiting.clear()
      recovering.clear()
      for (const key of copies.copies.keys()) stale.add(key)
    }
    else if (stale.size) {
      const visible = options.visibleFileIds()
      for (const key of stale) {
        const copy = copies.copies.get(key)
        if (copy && (copy.dirty || visible.has(copy.resource.id)))
          recovering.add(key)
      }
    }
  }, { flush: 'sync' })
  // Observe existing gate readiness only. Recovery must not start an SSH/WSL session for a hidden file.
  const stopRecovery = watchEffect(() => {
    if (!ready.value)
      return
    for (const key of recovering) {
      const copy = copies.copies.get(key)
      if (copy && options.canReconcile(copy.resource))
        refresh(copy)
    }
  })

  function flush() {
    timer = undefined
    const visible = options.visibleFileIds()
    for (const copy of copies.copies.values()) {
      const { spaceId, directoryId, revision, path } = copy.resource.data
      const paths = changed.get(JSON.stringify([spaceId, directoryId, revision]))
      if (!paths || typeof path !== 'string' || !affected(paths, path))
        continue
      if (copy.dirty || visible.has(copy.resource.id))
        refresh(copy)
      else
        stale.add(copy.key)
    }
    changed.clear()
  }

  const unsubscribe = options.spaces.onFilesChanged((event) => {
    if (event.kind !== 'changed' || !ready.value || !copies.copies.size)
      return
    const key = JSON.stringify([event.spaceId, event.directoryId, event.directoryRevision])
    const paths = changed.get(key) ?? new Set<string>()
    for (const path of event.paths ?? event.directories ?? [''])
      paths.add(path)
    changed.set(key, paths)
    timer ??= setTimeout(flush, 200)
  })

  return {
    activate(resource: ResourceRef) {
      const copy = copies.get(resource)
      if (copy && stale.has(copy.key))
        refresh(copy)
    },
    dispose() {
      unsubscribe()
      subscription.dispose()
      stopReady()
      stopRecovery()
      recovering.clear()
      clearTimeout(timer)
      stale.clear()
      waiting.clear()
      changed.clear()
    },
  }
}
