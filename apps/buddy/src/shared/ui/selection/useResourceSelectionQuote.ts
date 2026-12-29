import type { BuddyResourceQuote, BuddySelectionQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { SelectionReferenceRequest, SelectionReferenceResult } from './workbenchSelectionReferences'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { buddyMessageQuoteSchema, buddyResourceQuoteSchema, isBuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import { useEventListener } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { onScopeDispose, readonly, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { contentOverlayTarget } from '@/platform/desktop/contentOverlay'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { useContextMenu } from '@/shared/ui/useContextMenu'
import { getDirectSelectionReferenceTarget, useSelectionReferences } from './workbenchSelectionReferences'

export type PrepareResourceQuote<T extends BuddySelectionQuote = BuddyResourceQuote> = (quote: T, x: number, y: number, intent: 'menu' | 'quote') => (() => void) | null

let activeMenuClose: (() => void) | null = null

export function useResourceSelectionQuote(options: {
  viewId: () => string
  ownerKey: () => string
  visible: () => boolean
  language: () => BuddyLocale
  deliver?: (request: SelectionReferenceRequest, targetId: string) => SelectionReferenceResult | undefined
  notifyAdded?: (targetId: string) => boolean
  onAccepted?: (targetId: string, result: 'added' | 'duplicate') => void
}) {
  const { ownerDocument, ownerWindow } = useContentWindowScope()
  const references = useSelectionReferences()
  const message = useMessage()
  const { t } = useBuddyI18n(options.language)
  const menu = useContextMenu<SelectionReferenceRequest>()
  const pending = menu.target
  const dropdown = menu.dropdown((request) => {
    if (!request.targets.length)
      return [{ key: 'unavailable', label: t('desktop.chat.quoteNoTarget'), disabled: true }]
    const preferred = request.targets.find(target => target.id === request.defaultId)
    const children = request.targets.filter(target => target.id !== preferred?.id).map(target => ({ key: target.id, label: target.label }))
    return [
      ...(preferred ? [{ key: preferred.id, label: getDirectSelectionReferenceTarget(request) ? t('desktop.chat.quoteToCurrent') : t('desktop.chat.quoteToTarget', { title: preferred.label }) }] : []),
      ...(children.length ? [{ key: 'targets', label: t(preferred ? 'desktop.chat.quoteOtherTarget' : 'desktop.chat.quoteChooseTarget'), children }] : []),
    ]
  }, close)
  let disposed = false
  let generation = 0

  function close() {
    generation++
    menu.close()
    if (activeMenuClose === close)
      activeMenuClose = null
  }

  function add(request: SelectionReferenceRequest, targetId: string) {
    const result = options.deliver?.(request, targetId) ?? references?.add(request, targetId) ?? 'unavailable'
    if (result === 'added') {
      if (options.notifyAdded?.(targetId) ?? true)
        message.success(t('desktop.chat.quoteAddedToTarget', { title: request.targets.find(target => target.id === targetId)?.label ?? '' }))
      options.onAccepted?.(targetId, result)
    }
    else if (result === 'duplicate') {
      message.info(t('desktop.chat.quoteDuplicate'))
      options.onAccepted?.(targetId, result)
    }
    else {
      message.warning(t(result === 'limit' ? 'desktop.chat.quoteLimit' : 'desktop.chat.quoteTargetChanged'))
    }
  }

  function openRequest(request: SelectionReferenceRequest, x: number, y: number) {
    if (activeMenuClose && activeMenuClose !== close)
      activeMenuClose()
    close()
    if (disposed)
      return
    if (!options.visible() || request.viewId !== options.viewId() || !references?.isSourceCurrent(request)) {
      message.warning(t('desktop.chat.quoteTargetChanged'))
      return
    }
    menu.open({ x, y }, request)
    activeMenuClose = close
  }

  const prepare: PrepareResourceQuote<BuddySelectionQuote> = (quote, x, y, intent) => {
    if (disposed || !options.visible() || !references)
      return null
    close()
    const version = generation
    const request = references.capture(options.viewId(), quote)
    let consumed = false
    return () => {
      if (consumed || disposed)
        return
      consumed = true
      if (version !== generation || !options.visible() || (request && !references.isSourceCurrent(request))) {
        message.warning(t('desktop.chat.quoteTargetChanged'))
        return
      }
      if (!request) {
        const valid = isBuddyMessageQuote(quote) ? buddyMessageQuoteSchema.safeParse(quote).success : buddyResourceQuoteSchema.safeParse(quote).success
        message.warning(t(valid ? 'desktop.chat.quoteTargetChanged' : 'desktop.chat.quoteLimit'))
        return
      }
      const target = getDirectSelectionReferenceTarget(request)
      if (intent === 'quote' && target)
        add(request, target.id)
      else
        openRequest(request, x, y)
    }
  }

  function select(targetId: string) {
    const request = pending.value
    close()
    if (!disposed && options.visible() && request)
      add(request, targetId)
  }

  watch([options.viewId, options.ownerKey, options.visible, ownerDocument], close, { flush: 'sync' })
  useEventListener(ownerWindow, 'resize', close)
  useEventListener(ownerWindow, 'blur', () => {
    // A native overlay takes focus on mouse down and handles its own dismissal.
    if (!pending.value || !contentOverlayTarget(ownerDocument.value))
      close()
  })
  useEventListener(ownerDocument, 'keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === 'Tab')
      close()
  })
  onScopeDispose(() => {
    disposed = true
    close()
  })

  return { enabled: !!references, pending: readonly(pending), dropdown, prepare, openRequest, select, close }
}

export type ResourceSelectionQuote = ReturnType<typeof useResourceSelectionQuote>
