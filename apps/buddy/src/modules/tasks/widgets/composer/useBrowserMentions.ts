import type { BrowserDiscoveryIssue, DesktopBrowserPageReference } from '@buddy-shared/browser/browserDesktopApi'
import type { BrowserSource } from '@buddy-shared/browser/session'
import type { Ref } from 'vue'
import type { BrowserMentionContext } from './typing'
import type { BuddyTranslate } from '@/i18n/buddyI18n'
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { createBrowserTabQuote } from '@buddy-shared/browser/browserTabReference'
import { browserSourceSchema } from '@buddy-shared/browser/session'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

interface BrowserRow {
  option: ChatPromptContextOption
  source?: BrowserSource
  page?: DesktopBrowserPageReference
}

function option(value: string, label: string, description: string | null): ChatPromptContextOption {
  return { kind: 'browser', value, label, description, path: null }
}

export function useBrowserMentions(options: {
  context?: Readonly<Ref<BrowserMentionContext | undefined>>
  active: () => boolean
  query: () => string
  resetNavigation: () => void
  t: BuddyTranslate
}) {
  const { t } = options
  const pages = shallowRef<readonly DesktopBrowserPageReference[]>([])
  const request = shallowRef<symbol>()
  const failure = shallowRef<BrowserDiscoveryIssue | 'empty' | 'unavailable'>()
  const pending = computed(() => Boolean(request.value))
  const context = computed(() => options.active() ? options.context?.value : undefined)
  const sourceName = (source: BrowserSource) => t(`desktop.chat.browserSource.${source}`)
  const matches = computed(() => {
    const query = options.query().trim().toLocaleLowerCase()
    return pages.value.filter(page => !query || [page.title, page.origin].some(part => part?.toLocaleLowerCase().includes(query)))
  })
  const notice = computed(() => {
    if (failure.value)
      return t(`desktop.chat.browserIssue.${failure.value}`)
    return pages.value.length && !matches.value.length ? t('desktop.chat.sourcePickerNoMatches') : ''
  })
  const rows = computed<BrowserRow[]>(() => {
    const current = context.value
    if (!current || pending.value)
      return []
    if (!pages.value.length) {
      const preferred = current.preferredSource
      return [preferred, ...browserSourceSchema.options.filter(source => source !== preferred)].map(source => ({
        source,
        option: option(source, sourceName(source), t(`desktop.chat.browserSelect.${source}`)),
      }))
    }
    return [
      ...matches.value.map((page) => {
        const title = page.title.trim() || t('desktop.chat.browserOriginal', { source: sourceName(page.browser.source) })
        const description = [sourceName(page.browser.source), page.origin].filter(Boolean).join(' · ')
        return { page, option: option(page.referenceId, title, description) }
      }),
      { option: option('back', t('desktop.chat.browserChooseAgain'), null) },
    ]
  })

  function discard(current: BrowserMentionContext | undefined, ids: string[]) {
    if (current && ids.length)
      void current.api.discardReferences(current.conversationId, ids).catch(() => {})
  }

  function clear(current: BrowserMentionContext | undefined) {
    request.value = undefined
    discard(current, pages.value.map(page => page.referenceId))
    pages.value = []
    failure.value = undefined
  }
  watch(context, (_, previous) => clear(previous), { flush: 'sync' })
  onScopeDispose(() => clear(context.value))

  async function discover(source: BrowserSource, current: BrowserMentionContext) {
    const id = Symbol('browser tab discovery')
    request.value = id
    try {
      const result = await current.api.discoverForUser(source, current.conversationId)
      if (typeof result === 'string') {
        if (request.value === id)
          failure.value = result
        return
      }
      if (request.value !== id) {
        discard(current, result.map(page => page.referenceId))
        return
      }
      pages.value = result
      if (!result.length)
        failure.value = 'empty'
    }
    catch {
      if (request.value === id)
        failure.value = 'unavailable'
    }
    finally {
      if (request.value === id) {
        request.value = undefined
        options.resetNavigation()
      }
    }
  }

  function select(selected: ChatPromptContextOption) {
    const current = context.value
    const row = rows.value.find(row => row.option === selected)
    if (!current || !row)
      return
    if (row.page) {
      if (rows.value.some(other => other !== row && other.page && other.option.label === row.option.label && other.option.description === row.option.description)) {
        clear(current)
        failure.value = 'ambiguous'
        options.resetNavigation()
        return
      }
      // The selected reference now belongs to the draft; closing the picker releases only the rest.
      pages.value = pages.value.filter(page => page !== row.page)
      const source = sourceName(row.page.browser.source)
      return createBrowserTabQuote(row.page, row.option.label, t('desktop.chat.browserOriginal', { source }))
    }
    clear(current)
    options.resetNavigation()
    if (row.source)
      void discover(row.source, current)
  }

  return { rows, pending, notice, select, discard: (id: string) => discard(options.context?.value, [id]) }
}
