import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalConversationTree } from '@buddy-shared/conversation/conversationTree'
import type { Ref } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'

const lifecycleEvents = new Set(['run.queued', 'run.started', 'run.completed', 'run.failed', 'run.cancelled'])

export function useConversationTree(options: {
  api: Pick<LocalChatApi['conversations'], 'getTree'>
  getRun: LocalChatApi['runs']['get']
  onRunEvent: LocalChatApi['chat']['onRunEvent']
  conversationId: Readonly<Ref<string | null>>
  branchId: Readonly<Ref<string | null>>
  ready: Readonly<Ref<boolean>>
  language: Readonly<Ref<BuddyLocale>>
}) {
  const data = shallowRef<LocalConversationTree | null>(null)
  const loading = shallowRef(false)
  const error = shallowRef<string | null>(null)
  const visible = shallowRef(false)
  let generation = 0
  let disposed = false

  async function refresh() {
    const conversationId = options.conversationId.value
    if (!visible.value || !options.ready.value || !conversationId || disposed)
      return
    const current = ++generation
    loading.value = !data.value
    try {
      const result = await options.api.getTree(conversationId, options.branchId.value ?? undefined)
      if (current === generation) {
        data.value = result
        error.value = null
      }
    }
    catch (cause) {
      if (current === generation)
        error.value = resolveLocalChatErrorMessage(cause, options.language.value)
    }
    finally {
      if (current === generation)
        loading.value = false
    }
  }

  watch([options.conversationId, options.branchId, visible, options.ready], ([conversationId, branchId, shown, ready], [previousConversation, previousBranch], onCleanup) => {
    if (conversationId !== previousConversation || branchId !== previousBranch) {
      data.value = null
      error.value = null
    }
    if (!shown || !ready || !conversationId)
      return
    let observing = true
    const stop = options.onRunEvent(async (event) => {
      if (!observing || !lifecycleEvents.has(event.type))
        return
      if (!data.value?.nodes.some(node => node.runId === event.runId)) {
        const run = await options.getRun(event.runId).catch(() => null)
        if (run?.conversationId !== conversationId)
          return
      }
      if (observing)
        void refresh()
    })
    onCleanup(() => {
      observing = false
      stop()
      generation++
      loading.value = false
    })
    queueMicrotask(() => {
      if (observing)
        void refresh()
    })
  }, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
  })
  return {
    data: readonly(data),
    loading: readonly(loading),
    error: readonly(error),
    refresh,
    setVisible: (value: boolean) => {
      visible.value = value
    },
  }
}
