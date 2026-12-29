import type { ChatPromptContextOption } from '@/modules/prompt-input'

export type MentionSelection = ReadonlyMap<string, ChatPromptContextOption>
type Candidates = ReadonlyArray<{ option: ChatPromptContextOption }>

export function suggestionOptionKey(option: ChatPromptContextOption): string {
  return option.commandId ?? option.skill?.id ?? `${option.kind}:${option.value}:${option.path ?? ''}`
}

export function canSelectMention(option: ChatPromptContextOption) {
  return option.kind === 'file' || Boolean(option.actorReference || option.sessionReference || option.quoteReference)
}

export function toggleMention(selected: MentionSelection, option: ChatPromptContextOption): MentionSelection {
  const next = new Map(selected)
  const key = suggestionOptionKey(option)
  if (!next.delete(key) && canSelectMention(option))
    next.set(key, option)
  return next
}

export function selectMentionRange(base: MentionSelection, rows: Candidates, from: number, to: number): MentionSelection {
  const next = new Map(base)
  for (let index = Math.min(from, to); index <= Math.max(from, to); index++) {
    const option = rows[index]?.option
    if (option && canSelectMention(option)) {
      const key = suggestionOptionKey(option)
      next.delete(key)
      next.set(key, option)
    }
  }
  return next
}
