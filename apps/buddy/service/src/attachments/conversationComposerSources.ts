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

interface SourceServices {
  conversations: Pick<ConversationRepository, 'listResourceMessages'>
  attachments: Pick<AttachmentService, 'listForMessages'>
  publications: Pick<ConversationTreeRepository, 'listPublishedArtifactIds'>
  artifacts?: Pick<ArtifactService, 'listRecentArtifactLocations'>
}

export async function conversationComposerSources(services: SourceServices, conversationId: string, branchId: string, spaceId: string | null, { query, entryKind }: Pick<BuddyComposerSourceList, 'query' | 'entryKind'>): Promise<BuddyComposerSourceOption[]> {
  const messages = services.conversations.listResourceMessages(conversationId, branchId)
  const attachments = services.attachments.listForMessages(conversationId, messages.map(message => message.id))
  const term = query.toLowerCase()
  const matches = (option: BuddyComposerSourceOption) => (!entryKind || entryKind === option.kind) && matchesSource(option, term)
  const historical: BuddyComposerSourceOption[] = []
  for (const { candidates } of historicalComposerSources(messages, attachments, conversationId, branchId, spaceId)) {
    for (const { option } of candidates) {
      if (matches(option))
        historical.push(option)
    }
    if (historical.length >= CATEGORY_LIMIT)
      break
  }
  const result = historical.slice(0, CATEGORY_LIMIT)
  const visible = new Set(services.publications.listPublishedArtifactIds(conversationId, branchId))
  if (!visible.size || !services.artifacts)
    return result
  const locations = services.artifacts.listRecentArtifactLocations(conversationId).filter(({ resource, canonicalPath, linuxSnapshot }) => {
    if (!visible.has(resource.id))
      return false
    const name = basename(canonicalPath) || canonicalPath
    return matchesSource({ label: name, name, path: linuxSnapshot ? null : canonicalPath }, term)
  })
  const limit = result.length + CATEGORY_LIMIT
  for (let offset = 0; offset < locations.length; offset += CATEGORY_LIMIT) {
    const batch = locations.slice(offset, offset + CATEGORY_LIMIT)
    const entries = await Promise.all(batch.map(location => inspectArtifactSource(location, branchId)))
    for (const entry of entries) {
      if (entry && matches(entry))
        result.push(entry)
      if (result.length === limit)
        return result
    }
  }
  return result
}

function matchesSource(option: Pick<BuddyComposerSourceOption, 'label' | 'name' | 'path' | 'history'>, term: string) {
  return [option.label, option.name, option.path, option.history?.createdAt].filter(Boolean).join(' ').toLowerCase().includes(term)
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
