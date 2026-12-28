import type { BuddyComposerSourceList, BuddyComposerSourceOption } from '../../../shared/conversation/composerResource'
import type { ArtifactService, ConversationArtifactLocation } from '../artifacts/ArtifactService'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ConversationTreeRepository } from '../storage/conversationTreeRepository'
import type { AttachmentService } from './AttachmentService'
import { basename } from 'node:path'
import { resolveArtifactFile } from '../artifacts/ArtifactFileAccess'
import { historicalComposerSources } from './historicalComposerSources'
import { inspectLocalResource } from './localResource'

const CATEGORY_LIMIT = 32
const MAX_HISTORY_SCOPES = 4
const MAX_HISTORY_ENTRIES = 4096
const MAX_HISTORY_CHARACTERS = 2 * 1024 * 1024

interface SourceServices {
  conversations: Pick<ConversationRepository, 'listResourceMessages' | 'resourceHistoryRevision'>
  attachments: Pick<AttachmentService, 'listForMessages'>
  publications: Pick<ConversationTreeRepository, 'listPublishedArtifactIds'>
  artifacts?: Pick<ArtifactService, 'listRecentArtifactLocations'>
}

interface HistoryEntry {
  option: BuddyComposerSourceOption
  text: string
}

export class ComposerHistoryIndex {
  readonly #scopes = new Map<string, { revision: string, entries: HistoryEntry[] }>()

  search(services: SourceServices, conversationId: string, branchId: string, spaceId: string | null, term: string, entryKind?: BuddyComposerSourceList['entryKind']) {
    const key = JSON.stringify([conversationId, branchId, spaceId])
    const revision = services.conversations.resourceHistoryRevision(conversationId)
    const cached = this.#scopes.get(key)
    const result: BuddyComposerSourceOption[] = []
    const collect = ({ option, text }: HistoryEntry) => {
      if (result.length < CATEGORY_LIMIT && (!entryKind || option.kind === entryKind) && text.includes(term))
        result.push(option)
    }
    this.#scopes.delete(key)
    if (cached && cached.revision === revision) {
      this.#scopes.set(key, cached)
      for (const entry of cached.entries) {
        collect(entry)
        if (result.length === CATEGORY_LIMIT)
          break
      }
      return structuredClone(result)
    }

    const messages = services.conversations.listResourceMessages(conversationId, branchId)
    const attachments = services.attachments.listForMessages(conversationId, messages.map(message => message.id))
    const entries: HistoryEntry[] = []
    let characters = 0
    let cacheable = revision !== null
    for (const { candidates } of historicalComposerSources(messages, attachments, conversationId, branchId, spaceId)) {
      for (const { option } of candidates) {
        const entry = { option, text: searchText(option) }
        collect(entry)
        characters += entry.text.length
        cacheable &&= entries.length < MAX_HISTORY_ENTRIES && characters <= MAX_HISTORY_CHARACTERS
        if (cacheable)
          entries.push(entry)
        else if (result.length === CATEGORY_LIMIT)
          return result
      }
    }
    if (cacheable && revision !== null) {
      if (this.#scopes.size >= MAX_HISTORY_SCOPES)
        this.#scopes.delete(this.#scopes.keys().next().value!)
      this.#scopes.set(key, { revision, entries })
    }
    return structuredClone(result)
  }
}

export async function conversationComposerSources(services: SourceServices, history: ComposerHistoryIndex, conversationId: string, branchId: string, spaceId: string | null, { query, entryKind, section }: BuddyComposerSourceList, signal?: AbortSignal): Promise<BuddyComposerSourceOption[]> {
  const term = query.toLowerCase()
  const result = section === 'artifacts' ? [] : history.search(services, conversationId, branchId, spaceId, term, entryKind)
  if (section === 'history' || !services.artifacts)
    return result
  const visible = new Set(services.publications.listPublishedArtifactIds(conversationId, branchId))
  if (!visible.size)
    return result
  const locations = services.artifacts.listRecentArtifactLocations(conversationId).filter(({ resource, canonicalPath, linuxSnapshot }) => {
    if (!visible.has(resource.id))
      return false
    const name = basename(canonicalPath) || canonicalPath
    return searchText({ label: name, name, path: linuxSnapshot ? null : canonicalPath }).includes(term)
  })
  const limit = result.length + CATEGORY_LIMIT
  for (let offset = 0; offset < locations.length; offset += CATEGORY_LIMIT) {
    signal?.throwIfAborted()
    const batch = locations.slice(offset, offset + CATEGORY_LIMIT)
    const entries = await Promise.all(batch.map(location => inspectArtifactSource(location, branchId)))
    for (const entry of entries) {
      if (entry && (!entryKind || entryKind === entry.kind) && searchText(entry).includes(term))
        result.push(entry)
      if (result.length === limit)
        return result
    }
  }
  return result
}

function searchText(option: Pick<BuddyComposerSourceOption, 'label' | 'name' | 'path' | 'history'>) {
  return [option.label, option.name, option.path, option.history?.createdAt].filter(Boolean).join(' ').toLowerCase()
}

async function inspectArtifactSource(location: ConversationArtifactLocation, branchId: string): Promise<BuddyComposerSourceOption | null> {
  const { resource, canonicalPath, linuxSnapshot } = location
  try {
    const target = await resolveArtifactFile({ currentPath: canonicalPath })
    const metadata = await inspectLocalResource(target.path)
    return {
      category: 'artifact',
      description: resource.relativePath,
      label: metadata.name,
      ...metadata,
      path: linuxSnapshot && target.kind === 'file' ? null : target.path,
      source: { artifactId: resource.id, branchId, conversationId: resource.conversationId },
    }
  }
  catch {
    return null
  }
}
