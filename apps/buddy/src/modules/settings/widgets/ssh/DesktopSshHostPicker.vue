<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowImport20Regular, ChevronDown16Regular, Search16Regular } from '@vicons/fluent'
import { NButton, NInput, NSpin } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'

const props = defineProps<{ language: BuddyLocale, disabled: boolean }>()
const emit = defineEmits<{ select: [host: SshHostOption] }>()
const { t } = useBuddyI18n(() => props.language)
const open = shallowRef(false)
const query = shallowRef('')
const search = useTemplateRef<InputInst>('search')
const list = useTemplateRef<HTMLElement>('list')
const trigger = useTemplateRef<InstanceType<typeof NButton>>('trigger')
const candidates = shallowRef<SshHostOption[]>([])
const loading = shallowRef(false)
const failed = shallowRef(false)
const matches = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return candidates.value.filter(host => host.alias.toLowerCase().includes(keyword) || host.address?.toLowerCase().includes(keyword))
})

watch(open, async (show, _, onCleanup) => {
  if (!show)
    return
  let current = true
  onCleanup(() => current = false)
  query.value = ''
  candidates.value = []
  loading.value = true
  failed.value = false
  void nextTick(() => search.value?.focus())
  try {
    const hosts = await requireDesktopApi().app.ssh.candidates()
    if (current)
      candidates.value = hosts
  }
  catch {
    if (current)
      failed.value = true
  }
  finally {
    if (current)
      loading.value = false
  }
})

function close() {
  open.value = false
  trigger.value?.$el.focus({ preventScroll: true })
}
function select(host: SshHostOption) {
  close()
  emit('select', host)
}
function navigate(event: KeyboardEvent) {
  if (event.isComposing || !['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key) || !matches.value.length)
    return
  const buttons = Array.from(list.value!.querySelectorAll('button'))
  const index = buttons.findIndex(button => button === event.target)
  if (event.key === 'Enter' && index === -1) {
    event.preventDefault()
    select(matches.value[0]!)
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const next = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (next < 0)
      search.value?.focus()
    else
      buttons[next]?.focus()
  }
}
</script>

<template>
  <ContentWindowPopover v-model:show="open" trigger="click" placement="bottom-end" raw class="buddy-raw-popover" :disabled="disabled" :show-arrow="false">
    <template #trigger="triggerProps">
      <NButton ref="trigger" v-bind="triggerProps" type="primary" size="small" :disabled="disabled" aria-haspopup="dialog" :aria-expanded="open">
        <template #icon>
          <DesktopIcon :component="ArrowImport20Regular" :size="16" />
        </template>
        {{ t('desktop.ssh.import') }}
        <DesktopIcon class="ml-1" :component="ChevronDown16Regular" :size="14" />
      </NButton>
    </template>
    <section
      class="w-[22rem] max-w-[calc(100vw_-_2rem)] overflow-hidden rounded-menu border border-solid border-border bg-raised shadow-overlay text-fg"
      role="dialog" :aria-label="t('desktop.ssh.import')" @keydown.esc.stop.prevent="close" @keydown="navigate"
    >
      <div class="p-2 border-b border-b-solid border-b-border">
        <NInput ref="search" v-model:value="query" size="small" clearable :placeholder="t('desktop.ssh.search')" :input-props="{ 'aria-label': t('desktop.ssh.search'), 'spellcheck': false }">
          <template #prefix>
            <DesktopIcon :component="Search16Regular" class="text-muted" :size="16" />
          </template>
        </NInput>
      </div>
      <div ref="list" class="grid max-h-[min(20rem,48vh)] gap-0.5 overflow-y-auto overscroll-contain p-1.5" :aria-busy="loading">
        <NSpin v-if="loading" :size="18" class="justify-self-center my-5" />
        <p v-else-if="failed" role="alert" class="m-0 p-3 text-[13px] text-danger">
          {{ t('desktop.ssh.listFailed') }}
        </p>
        <p v-else-if="!matches.length" role="status" class="m-0 px-3 py-5 text-center text-[13px] text-muted">
          {{ t(candidates.length ? 'desktop.ssh.noMatches' : 'desktop.ssh.noCandidates') }}
        </p>
        <button
          v-for="host in matches" :key="host.alias" type="button"
          class="ui-focus-ring transition-state-colors flex min-w-0 cursor-pointer items-center gap-2.5 rounded-menu-item border-0 bg-transparent p-2 text-left text-fg hover:bg-hover focus-visible:bg-hover"
          @click="select(host)"
        >
          <span class="grid h-8 w-8 shrink-0 place-items-center rounded-control bg-accent-subtle text-accent-text">
            <DesktopIcon :component="SshHostIcon" :size="19" />
          </span>
          <span class="grid min-w-0 gap-0.5">
            <strong class="truncate text-[14px] font-550">{{ host.alias }}</strong>
            <span v-if="host.address" class="truncate text-xs text-muted">{{ host.address }}</span>
          </span>
        </button>
      </div>
    </section>
  </ContentWindowPopover>
</template>
