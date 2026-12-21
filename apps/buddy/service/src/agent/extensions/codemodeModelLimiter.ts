export interface CodemodeModelLimiter {
  acquire: (signal?: AbortSignal) => Promise<void>
  release: () => void
  drain: () => void
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  const message = reason instanceof Error && reason.message ? reason.message : 'The operation was aborted.'
  return Object.assign(new Error(message), { name: 'AbortError' })
}

export function createCodemodeModelLimiter(getLimit: () => number): CodemodeModelLimiter {
  let active = 0
  const waiting: Array<() => void> = []
  const currentLimit = () => Math.max(1, Math.floor(getLimit()))
  const drain = () => {
    while (active < currentLimit() && waiting.length > 0) {
      const next = waiting.shift()!
      active += 1
      next()
    }
  }
  const release = () => {
    active = Math.max(0, active - 1)
    drain()
  }
  return {
    async acquire(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted)
        throw abortError(signal)
      if (active < currentLimit() && waiting.length === 0) {
        active += 1
        return
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false
        let grant!: () => void
        const onAbort = () => {
          if (settled)
            return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          const index = waiting.indexOf(grant)
          if (index >= 0)
            waiting.splice(index, 1)
          reject(abortError(signal))
        }
        grant = () => {
          if (settled)
            return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          if (signal?.aborted) {
            release()
            reject(abortError(signal))
            return
          }
          resolve()
        }
        waiting.push(grant)
        if (signal?.aborted)
          onAbort()
        else
          signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    release,
    drain,
  }
}
