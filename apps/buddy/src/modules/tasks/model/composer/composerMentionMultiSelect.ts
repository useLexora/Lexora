import type { ChatPromptContextOption } from '@/modules/prompt-input'

export function suggestionOptionKey(option: ChatPromptContextOption): string {
  return option.commandId ?? option.skill?.id ?? `${option.kind}:${option.value}:${option.path ?? ''}`
}

export function toggleSuggestionKey(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected)
  if (next.has(key))
    next.delete(key)
  else
    next.add(key)
  return next
}

type Candidates = ReadonlyArray<{ option: ChatPromptContextOption }>

export function rangeSuggestionKeys(options: Candidates, fromIndex: number, toIndex: number): Set<string> {
  const keys = new Set<string>()
  for (let index = Math.min(fromIndex, toIndex); index <= Math.max(fromIndex, toIndex); index++) {
    const option = options[index]?.option
    if (option?.kind === 'file')
      keys.add(suggestionOptionKey(option))
  }
  return keys
}

export function selectedMentionFileOptions(options: Candidates, selected: ReadonlySet<string>): ChatPromptContextOption[] {
  return options
    .map(({ option }) => option)
    .filter(option => option.kind === 'file' && selected.has(suggestionOptionKey(option)))
}
