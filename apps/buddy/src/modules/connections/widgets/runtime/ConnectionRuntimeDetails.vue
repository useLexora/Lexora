<script setup lang="ts">
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NSpin } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import runtimeImage from '../../assets/runtime.webp'
import ConnectionRuntimeArchive from './ConnectionRuntimeArchive.vue'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale, hostName: string }>()
const { t } = useBuddyI18n(() => props.language)
const { cache, inspecting, busy, operation, wslSupported, refreshRuntime } = props.state
const verified = computed(() => cache.value?.entries.filter(entry => entry.status === 'verified').length ?? 0)
const bytes = computed(() => cache.value?.entries.reduce((total, entry) => total + entry.bytes, 0) ?? 0)
const unavailable = computed(() => cache.value?.entries.some(entry => entry.status === 'unavailable'))
</script>

<template>
  <section class="grid min-w-0 gap-4 text-[13px] leading-relaxed text-fg">
    <header class="grid justify-items-center gap-1.5 pt-2 text-center">
      <img class="size-16 object-contain select-none" :src="runtimeImage" alt="" draggable="false">
      <h2 class="m-0 text-[17px] font-600 leading-snug text-strong">
        {{ t('connectionRuntime.title') }}
      </h2>
      <div class="flex flex-wrap items-center justify-center gap-x-2 text-xs text-muted" role="status">
        <span v-if="cache">v{{ cache.version }}</span>
        <template v-if="inspecting && !operation">
          <NSpin :size="14" />
          {{ t('connectionRuntime.loading') }}
        </template>
        <span v-else-if="cache" :class="{ 'text-success': verified }">{{ t('connectionRuntime.count', { count: verified, total: cache.entries.length }) }}</span>
      </div>
    </header>
    <p class="m-0 text-muted">
      {{ t(wslSupported ? 'connectionRuntime.descriptionWsl' : 'connectionRuntime.description') }}
    </p>
    <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
      <dt class="text-muted">
        {{ t('connectionRuntime.host') }}
      </dt>
      <dd class="m-0 text-right [overflow-wrap:anywhere]">
        {{ hostName }}
      </dd>
      <template v-if="cache && !unavailable">
        <dt class="text-muted">
          {{ t('connectionRuntime.cache') }}
        </dt>
        <dd class="m-0 text-right tabular-nums">
          {{ formatFileSize(bytes) }}
        </dd>
      </template>
    </dl>
    <div v-if="(!cache || unavailable) && !inspecting" class="grid justify-items-start gap-2" role="alert">
      <span class="text-danger">{{ t('connectionRuntime.failed') }}</span>
      <NButton size="small" :disabled="busy" @click="refreshRuntime">
        {{ t('desktop.wsl.retry') }}
      </NButton>
    </div>
    <ConnectionRuntimeArchive v-for="entry in cache?.entries" :key="entry.target" :entry="entry" :state="state" :language="language" />
    <p v-if="cache" class="m-0 text-xs leading-relaxed text-muted">
      {{ t('connectionRuntime.note') }}
      <span v-if="cache.entries.some(entry => !entry.verification)">{{ t('connectionRuntime.importHint') }}</span>
    </p>
  </section>
</template>
