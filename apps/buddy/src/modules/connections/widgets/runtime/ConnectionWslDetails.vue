<script setup lang="ts">
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { PlugConnected20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import wslImage from '../../assets/wsl.webp'
import ConnectionWslConfirm from './ConnectionWslConfirm.vue'
import ConnectionWslRescan from './ConnectionWslRescan.vue'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale, distribution: WslDistribution }>()
const { t } = useBuddyI18n(() => props.language)
const { busy, listing, listFailed, preparing } = props.state
const pending = computed(() => preparing.value?.id === props.distribution.id)
const release = computed(() => listFailed.value ? undefined : props.distribution.prepared)
const selected = shallowRef<WslDistribution | null>(null)
</script>

<template>
  <section class="grid min-w-0 gap-4 text-[13px] leading-relaxed text-fg">
    <header class="grid justify-items-center gap-1.5 pt-2 text-center">
      <img :src="wslImage" class="w-[88px] h-[81px] max-w-full object-contain select-none" alt="" draggable="false">
      <h2 class="m-0 text-[18px] font-600 text-strong leading-snug [overflow-wrap:anywhere]">
        {{ distribution.name }}
      </h2>
      <span class="text-muted">WSL 2 · {{ release ? release.target === 'linux-x64' ? 'Linux x64' : 'Linux ARM64' : t('connectionRuntime.wsl.arch') }}</span>
    </header>
    <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-t border-t-solid border-t-border pt-4">
      <dt class="text-muted">
        {{ t('connectionRuntime.wsl.status') }}
      </dt>
      <dd class="m-0 text-right" :class="{ 'text-success': release && !pending }" role="status">
        {{ t(pending ? 'connectionRuntime.wsl.preparing' : release ? 'connectionRuntime.wsl.prepared' : 'connectionRuntime.wsl.unknown') }}
      </dd>
      <dt class="text-muted">
        {{ t('connectionRuntime.wsl.host') }}
      </dt>
      <dd class="m-0 text-right">
        {{ t('desktop.wsl.local') }}
      </dd>
      <template v-if="release">
        <dt class="text-muted">
          {{ t('connectionRuntime.wsl.runtime') }}
        </dt>
        <dd class="m-0 text-right [overflow-wrap:anywhere]">
          v{{ release.version }}
        </dd>
      </template>
    </dl>
    <div class="grid gap-2">
      <NButton block type="primary" :loading="pending" :disabled="listing || busy || listFailed" @click="selected = distribution">
        <template #icon>
          <DesktopIcon :component="PlugConnected20Regular" :size="18" />
        </template>
        {{ t(release ? 'connectionRuntime.wsl.again' : 'connectionRuntime.wsl.prepare') }}
      </NButton>
      <ConnectionWslRescan block :state="state" :language="language" />
    </div>
    <p class="m-0 text-xs leading-relaxed text-muted">
      {{ t('connectionRuntime.wsl.note') }}
    </p>
    <ConnectionWslConfirm v-if="selected" :state="state" :language="language" :distribution="selected" @close="selected = null" @added="selected = null" />
  </section>
</template>
