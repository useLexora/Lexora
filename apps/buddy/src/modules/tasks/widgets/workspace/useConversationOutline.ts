import type { LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'
import type { Ref } from 'vue'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { projectChatOutlineItems } from '../../model/transcript/chatOutline'

interface UseConversationOutlineOptions {
  activeBranchId: Readonly<Ref<string | null>>
  activeConversationId: Readonly<Ref<string | null>>
  loadMessages: () => Promise<readonly LocalOutlineMessage[]>
  tail: Readonly<Ref<string | null>>
  revision: Readonly<Ref<string>>
}

export function useConversationOutline(options: UseConversationOutlineOptions) {
  const isLoading = shallowRef(false)
  const failed = shallowRef(false)
  const messages = shallowRef<readonly LocalOutlineMessage[]>([])
  const items = computed(() => projectChatOutlineItems(messages.value))
  let generation = 0
  async function refresh() {
    const request = ++generation
    failed.value = false
    isLoading.value = true
    try {
      const next = await options.loadMessages()
      if (generation === request)
        messages.value = next
    }
    catch {
      if (generation === request)
        failed.value = true
    }
    finally {
      if (generation === request)
        isLoading.value = false
    }
  }
  watch([options.activeConversationId, options.activeBranchId, options.tail, options.revision], ([id, branch], previous) => {
    if (previous?.[0] !== id || previous?.[1] !== branch) {
      generation++
      messages.value = []
      isLoading.value = false
      failed.value = false
    }
    if (id && branch)
      void refresh()
  }, { immediate: true })
  onScopeDispose(() => generation++)

  function prepare() {
    if (failed.value)
      void refresh()
  }

  return { isLoading, failed, items, prepare }
}
