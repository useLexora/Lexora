import { onScopeDispose, shallowRef } from 'vue'

/** Keep at most one read in flight, including when a change arrives during a refresh. */
export function useChannelSnapshot<T>(read: () => Promise<T>, subscribe: (changed: () => void) => () => void) {
  const snapshot = shallowRef<T>()
  const failed = shallowRef(false)
  const loading = shallowRef(false)
  let disposed = false
  let dirty = false
  let pending: Promise<void> | undefined

  async function load() {
    loading.value = true
    while (dirty) {
      dirty = false
      try {
        const next = await read()
        if (!disposed && !dirty) {
          snapshot.value = next
          failed.value = false
        }
      }
      catch {
        if (!disposed && !dirty)
          failed.value = true
      }
    }
    loading.value = false
    pending = undefined
  }

  function refresh() {
    if (disposed)
      return
    dirty = true
    pending ??= Promise.resolve().then(load)
    return pending
  }

  const unsubscribe = subscribe(refresh)
  onScopeDispose(() => {
    disposed = true
    dirty = false
    unsubscribe()
  })
  void refresh()
  return { snapshot, failed, loading, refresh }
}
