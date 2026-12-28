import type { LocalConversationTimelineItem } from '@buddy-shared/conversation/conversationApi'
import type { Ref } from 'vue'
import { computed, shallowRef, watch } from 'vue'
import { getChatMessageDisplayText } from '../../model/transcript/chatMessageContent'

export interface ChatFindMatch {
  messageId: string
}

export function collectChatFindMatches(
  items: readonly LocalConversationTimelineItem[],
  query: string,
): ChatFindMatch[] {
  const needle = query.trim().toLowerCase()
  if (!needle)
    return []
  const matches: ChatFindMatch[] = []
  for (const item of items) {
    if (item.kind !== 'message')
      continue
    const text = getChatMessageDisplayText(item).toLowerCase()
    if (text.includes(needle))
      matches.push({ messageId: item.id })
  }
  return matches
}

export function useChatTranscriptFind(
  timelineItems: Readonly<Ref<readonly LocalConversationTimelineItem[]>>,
  reveal: (messageId: string) => void | Promise<void>,
) {
  const opened = shallowRef(false)
  const query = shallowRef('')
  const activeIndex = shallowRef(0)
  const matches = computed(() => collectChatFindMatches(timelineItems.value, query.value))

  watch(matches, (next) => {
    if (!next.length) {
      activeIndex.value = 0
      return
    }
    if (activeIndex.value >= next.length)
      activeIndex.value = next.length - 1
  })

  function open() {
    opened.value = true
  }

  function close() {
    opened.value = false
    query.value = ''
    activeIndex.value = 0
  }

  async function revealActive() {
    const match = matches.value[activeIndex.value]
    if (!match)
      return
    await reveal(match.messageId)
  }

  async function search(value: string) {
    query.value = value
    activeIndex.value = 0
    if (value.trim())
      await revealActive()
  }

  async function next() {
    if (!matches.value.length)
      return
    activeIndex.value = (activeIndex.value + 1) % matches.value.length
    await revealActive()
  }

  async function previous() {
    if (!matches.value.length)
      return
    activeIndex.value = (activeIndex.value - 1 + matches.value.length) % matches.value.length
    await revealActive()
  }

  return {
    opened,
    query,
    matches,
    activeIndex,
    open,
    close,
    search,
    next,
    previous,
  }
}
