import type { ChatPromptContextOption } from '@/modules/prompt-input'

export const mentionTabs = ['all', 'files', 'actors', 'sessions', 'pages', 'quotes'] as const
export type MentionTab = typeof mentionTabs[number]
export type MentionEntryKindFilter = NonNullable<ChatPromptContextOption['entryKind']>

export const mentionCategories = ['actors', 'current', 'space', 'external', 'history', 'artifact', 'sessions', ''] as const

export function isFileTab(tab: MentionTab) {
  return tab === 'all' || tab === 'files'
}

export function parseMentionTypeFilter(query: string): { entryKind?: MentionEntryKindFilter, filterQuery: string } {
  const prefix = /^(fi|fo):/iu.exec(query)
  if (!prefix)
    return { filterQuery: query }
  return {
    entryKind: prefix[1]!.toLowerCase() === 'fo' ? 'directory' : 'file',
    filterQuery: query.slice(prefix[0].length),
  }
}

export function matchesMentionTab(option: ChatPromptContextOption, tab: MentionTab): boolean {
  switch (tab) {
    case 'all': return true
    case 'files': return option.kind === 'file'
    case 'actors': return option.kind === 'actorReference'
    case 'sessions': return option.kind === 'sessionReference' || option.kind === 'sessionGroup'
    case 'pages': return option.kind === 'browser'
    case 'quotes': return option.kind === 'quoteReference'
  }
}
