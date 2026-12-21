import type { Ref } from 'vue'
import type { ReaderActionInput, ReaderSend } from './readerProtocol'
import { useEventListener, useIntersectionObserver, useMutationObserver } from '@vueuse/core'
import { onScopeDispose, shallowRef, watch } from 'vue'

export function useReaderResultRead(root: Readonly<Ref<HTMLElement | null>>, resultRunId: Readonly<Ref<string | null>>, token: Readonly<Ref<string | undefined>>, topic: Readonly<Ref<string>>, send: ReaderSend) {
  const targets = shallowRef<HTMLElement[]>([])
  let reported = new Map<string, Extract<ReaderActionInput, { action: 'read-result' }>>()
  let frame: number | null = null
  let disposed = false
  function check() {
    frame = null
    if (disposed)
      return
    const id = resultRunId.value
    const viewport = root.value
    const elements = (id || token.value) && viewport ? [...viewport.querySelectorAll<HTMLElement>('[data-result-run-id]')].filter(element => !id || element.dataset.resultRunId === id) : []
    if (elements.length !== targets.value.length || elements.some((element, index) => targets.value[index] !== element))
      targets.value = elements
    const visible: typeof reported = new Map()
    for (const element of elements) {
      if (document.visibilityState !== 'visible' || !viewport)
        break
      const bounds = element.getBoundingClientRect()
      const clip = viewport.getBoundingClientRect()
      const left = Math.max(0, bounds.left, clip.left)
      const right = Math.min(innerWidth, bounds.right, clip.right)
      const top = Math.max(0, bounds.top, clip.top)
      const bottom = Math.min(innerHeight, bounds.bottom, clip.bottom)
      if (right <= left || bottom <= top || !element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)))
        continue
      const runId = element.dataset.resultRunId!
      const messageId = element.dataset.resultMessageId
      const key = JSON.stringify([topic.value, token.value, runId, messageId])
      const evidence = { action: 'read-result' as const, runId, ...(token.value && { token: token.value, ...(messageId && { messageId }) }) }
      if (!visible.has(key) && !reported.has(key))
        send(evidence)
      visible.set(key, evidence)
    }
    for (const [key, evidence] of reported) {
      if (evidence.token && !visible.has(key))
        send({ ...evidence, hidden: true })
    }
    reported = visible
  }
  function schedule() {
    if (frame === null && !disposed)
      frame = requestAnimationFrame(check)
  }
  watch([root, resultRunId, token, topic], schedule, { immediate: true, flush: 'post' })
  useMutationObserver(root, schedule, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-result-run-id', 'data-result-message-id'] })
  useIntersectionObserver(targets, schedule, { root })
  useEventListener(root, 'scroll', schedule, { passive: true })
  useEventListener(window, 'resize', schedule)
  useEventListener(document, 'visibilitychange', schedule)
  onScopeDispose(() => {
    disposed = true
    if (frame !== null)
      cancelAnimationFrame(frame)
  })
}
