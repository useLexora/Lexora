<script setup lang="ts">
import type { WebToolPresentation } from '@buddy-shared/runs/runEventPresentation'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { isWebSourceUrl } from '@buddy-shared/runs/runEventPresentation'
import { webResultGroups } from '@buddy-shared/runs/webToolDisplay'
import { ArrowUpRight20Regular } from '@vicons/fluent'
import { computed, shallowReactive } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopLinkScope from '@/shared/ui/markdown/DesktopLinkScope.vue'
import { webErrorLabel } from '../../model/transcript/chatToolDisplay'
import BuddyChatWebSourceLink from './BuddyChatWebSourceLink.vue'
import { useChatContent } from './chatContentContext'

const props = defineProps<{
  language: BuddyLocale
  result: NonNullable<WebToolPresentation['result']>
  truncated: boolean
}>()
const { t } = useBuddyI18n(() => props.language)
const actions = useChatContent()
const previewSize = 3
const expanded = shallowReactive(new Set<number>())

function toggleSources(index: number) {
  if (!expanded.delete(index))
    expanded.add(index)
}

function excerptBody(excerpt: string, title: string) {
  const heading = /^#{1,6}\s+/.exec(excerpt)
  if (heading && title && excerpt.startsWith(`${heading[0]}${title} `))
    return excerpt.slice(heading[0].length + title.length).trim()
  return excerpt.trim()
}

const groups = computed(() => webResultGroups(props.result.items).map((group) => {
  if (group.operation === 'search') {
    const { item } = group
    const sources = item.sources.filter(source => isWebSourceUrl(source.url)).map(source => ({ ...source, host: new URL(source.url).hostname }))
    const note = !item.ok
      ? webErrorLabel(item.code, item.operation, t)
      : !sources.length ? t('desktop.chat.web.noSources') : item.reason ? t(`desktop.chat.web.weak.${item.reason}`) : ''
    return { operation: group.operation, query: item.query, sources, note }
  }
  const { items, title, host } = group
  const first = items[0]!
  const excerpts = new Set<string>()
  const urls = new Set<string>()
  const notes: string[] = []
  let missing = 0
  for (const item of items) {
    if (host && item.ok && item.found !== false && item.excerpt)
      excerpts.add(excerptBody(item.excerpt, title))
    if (item.anchorFound === false)
      missing++
    else if (item.url && isWebSourceUrl(item.url))
      urls.add(item.url)
  }
  if (!urls.size && first.url && isWebSourceUrl(first.url))
    urls.add(first.url)
  if (!first.ok)
    notes.push(webErrorLabel(first.code, first.operation, t))
  if (missing)
    notes.push(t('desktop.chat.web.anchorMissing', { count: missing }))
  if (items.some(item => item.found === false))
    notes.push(t('desktop.chat.web.noMatch'))
  if (items.some(item => item.acquisitionIncomplete))
    notes.push(t('desktop.chat.web.incomplete'))
  if (first.ok && !urls.size)
    notes.push(t('desktop.chat.web.noSources'))
  const titleLink = props.result.items.length > items.length && urls.size === 1 ? [...urls][0] : undefined
  return { operation: group.operation, title: title || host, host, titleLink, urls: titleLink ? [] : [...urls], excerpts: [...excerpts], notes }
}))
</script>

<template>
  <DesktopLinkScope
    class="grid min-w-0 gap-3 text-[length:var(--buddy-chat-caption-font-size)] leading-normal text-muted [overflow-wrap:anywhere]"
    :identity="result" :open-web-link="actions.openWebLink" :web-link-menu="actions.webLinkMenu" :on-link-error="actions.onLinkError"
  >
    <div v-for="(group, index) in groups" :key="index" class="grid min-w-0 gap-1">
      <template v-if="group.operation === 'search'">
        <bdi v-if="groups.length > 1 && group.query" class="text-fg">{{ group.query }}</bdi>
        <ul v-if="group.sources.length" class="m-0 grid min-w-0 list-none gap-2 p-0">
          <li v-for="source in expanded.has(index) ? group.sources : group.sources.slice(0, previewSize)" :key="source.url" class="min-w-0">
            <BuddyChatWebSourceLink :url="source.url" :title="source.title" :host="source.host" />
            <bdi v-if="source.snippet && source.snippet !== source.title" class="line-clamp-2">{{ source.snippet }}</bdi>
          </li>
        </ul>
        <button
          v-if="group.sources.length > previewSize" class="w-fit border-0 bg-transparent p-0 text-muted text-[length:var(--buddy-chat-caption-font-size)] cursor-pointer hover:text-accent-text focus-visible:outline-focus"
          type="button" :aria-expanded="expanded.has(index)" @click="toggleSources(index)"
        >
          {{ expanded.has(index) ? t('desktop.chat.web.collapse') : t('desktop.chat.web.showMore', { count: group.sources.length - previewSize }) }}
        </button>
        <span v-if="group.note">{{ group.note }}</span>
      </template>
      <template v-else>
        <BuddyChatWebSourceLink v-if="group.titleLink" :url="group.titleLink" :title="group.title" :host="group.host" />
        <div v-else-if="groups.length > 1 && group.title" class="flex min-w-0 items-baseline gap-2">
          <bdi class="min-w-0 truncate text-fg">{{ group.title }}</bdi>
          <span v-if="group.host && group.host !== group.title" class="max-w-[45%] shrink-0 truncate" dir="ltr">{{ group.host }}</span>
        </div>
        <blockquote v-for="excerpt in group.excerpts" :key="excerpt" class="m-0 min-w-0 line-clamp-4 border-l-2 border-l-solid border-border pl-2">
          <bdi>{{ excerpt }}</bdi>
        </blockquote>
        <div v-if="group.urls.length || group.notes.length" class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <a
            v-for="(url, linkIndex) in group.urls" :key="url" :href="url" rel="noreferrer noopener"
            class="inline-flex items-center gap-0.5 text-accent-text no-underline hover:underline focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus"
          >
            {{ group.urls.length === 1 ? t('desktop.chat.web.openOriginal') : t('desktop.chat.web.openFragment', { index: linkIndex + 1 }) }}
            <DesktopIcon :component="ArrowUpRight20Regular" :size="13" aria-hidden="true" />
          </a>
          <span v-for="note in group.notes" :key="note">{{ note }}</span>
        </div>
      </template>
    </div>
    <div v-if="truncated">
      {{ t('desktop.chat.web.more') }}
    </div>
  </DesktopLinkScope>
</template>
