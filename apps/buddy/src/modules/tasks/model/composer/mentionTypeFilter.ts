import type { ChatPromptContextOption } from '@/modules/prompt-input'

/**
 * Optional `@fo:` / `@fi:` mention type filters (R-15).
 * TODO: wire to desktop.chat settings UI (LexoraConfig) so users can disable this.
 */
export const MENTION_TYPE_FILTER_ENABLED = true

export type MentionEntryKindFilter = 'file' | 'directory'

export interface ParsedMentionTypeFilter {
  entryKind?: MentionEntryKindFilter
  filterQuery: string
}

const MENTION_TYPE_PREFIX = /^(fo|fi):(.*)$/iu

export function parseMentionTypeFilter(
  query: string,
  enabled = MENTION_TYPE_FILTER_ENABLED,
): ParsedMentionTypeFilter {
  if (!enabled)
    return { filterQuery: query }
  const match = MENTION_TYPE_PREFIX.exec(query)
  if (!match)
    return { filterQuery: query }
  return {
    entryKind: match[1]!.toLowerCase() === 'fo' ? 'directory' : 'file',
    filterQuery: match[2]!,
  }
}

export function matchesMentionEntryKind(
  option: Pick<ChatPromptContextOption, 'kind' | 'entryKind'>,
  entryKind?: MentionEntryKindFilter,
): boolean {
  if (!entryKind)
    return true
  if (option.kind !== 'file')
    return false
  return (option.entryKind ?? 'file') === entryKind
}

export function filterOptionsByMentionEntryKind<T extends Pick<ChatPromptContextOption, 'kind' | 'entryKind'>>(
  options: ReadonlyArray<T>,
  entryKind?: MentionEntryKindFilter,
): T[] {
  if (!entryKind)
    return [...options]
  return options.filter(option => matchesMentionEntryKind(option, entryKind))
}
