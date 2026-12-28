import { shallowReactive } from 'vue'

const headings = shallowReactive(new Map<string, number>())

export function setActiveHeading(viewId: string, index: number | null) {
  if (index == null)
    headings.delete(viewId)
  else
    headings.set(viewId, index)
}

export function clearActiveHeading(viewId: string) {
  headings.delete(viewId)
}

export function activeHeadingOf(viewId: string | undefined): number | null {
  if (!viewId)
    return null
  return headings.get(viewId) ?? null
}
