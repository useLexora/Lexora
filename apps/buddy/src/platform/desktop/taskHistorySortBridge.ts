export interface TaskHistoryCrossWindowSort {
  sourceKey: string
  targetKey: string
  position: 'before' | 'after'
}

type Handler = (request: TaskHistoryCrossWindowSort) => boolean

let handler: Handler | null = null

// Content windows share the main renderer, so the sidebar controller registers this module-level bridge directly.
export function registerTaskHistoryCrossWindowSort(next: Handler): () => void {
  handler = next
  return () => {
    if (handler === next)
      handler = null
  }
}

export function requestTaskHistoryCrossWindowSort(request: TaskHistoryCrossWindowSort): boolean {
  return handler?.(request) ?? false
}
