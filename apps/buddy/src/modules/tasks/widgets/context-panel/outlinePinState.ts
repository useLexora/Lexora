import type { ResourceRef } from '@/workbench/common/workbench'
import { shallowReactive } from 'vue'

const pinnedDocuments = shallowReactive(new Set<string>())

/** Anchors the outline pin state to the document, independent of its view, tab, or session. */
export function outlineDocumentKey(resource: ResourceRef): string {
  const data = resource.data as Readonly<Record<string, unknown>>
  return [resource.scheme, String(data.spaceId ?? ''), String(data.directoryId ?? ''), String(data.path ?? resource.id)].join(':')
}

export function isOutlineDocumentPinned(key: string): boolean {
  return pinnedDocuments.has(key)
}

export function setOutlineDocumentPinned(key: string, pinned: boolean) {
  if (pinned)
    pinnedDocuments.add(key)
  else
    pinnedDocuments.delete(key)
}
