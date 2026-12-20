<script setup lang="ts">
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronRight16Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import wslImage from '../../assets/wsl.webp'
import ConnectionWslConfirm from './ConnectionWslConfirm.vue'
import ConnectionWslRescan from './ConnectionWslRescan.vue'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale }>()
const emit = defineEmits<{ close: [], added: [id: string] }>()
const { t } = useBuddyI18n(() => props.language)
const { wslSupported, listing, listFailed, distributions, busy } = props.state
const choices = computed(() => distributions.value.filter(item => !item.prepared))
const selected = shallowRef<WslDistribution | null>(null)
</script>

<template>
  <ConnectionWslConfirm v-if="selected" :distribution="selected" :state="state" :language="language" @added="emit('added', $event)" @close="selected = null" />
  <ContentWindowModal v-else show preset="card" class="w-[min(29rem,calc(100vw-2rem))]" @update:show="!$event && emit('close')">
    <template #header>
      <div class="flex items-center gap-2">
        {{ t('connectionRuntime.wsl.title') }}
        <DesktopExperimentalTag :language="language" />
      </div>
    </template>
    <div class="grid min-w-0 gap-3 text-[13px] leading-relaxed text-muted">
      <span v-if="!wslSupported">{{ t('connectionRuntime.wsl.unsupported') }}</span>
      <div v-else-if="listing" class="flex items-center gap-2" role="status">
        <NSpin :size="16" />
        {{ t('connectionRuntime.wsl.detecting') }}
      </div>
      <span v-else-if="listFailed" role="alert" class="text-danger">{{ t('desktop.wsl.listFailed') }}</span>
      <span v-else-if="!distributions.length" role="status">{{ t('desktop.wsl.empty') }}</span>
      <span v-else-if="!choices.length" role="status">{{ t('connectionRuntime.wsl.allPrepared') }}</span>
      <template v-else>
        <p class="m-0">
          {{ t('connectionRuntime.wsl.select') }}
        </p>
        <div class="grid min-w-0 gap-1 max-h-[46vh] overflow-y-auto">
          <button
            v-for="item in choices" :key="item.id" type="button" :disabled="busy"
            class="ui-focus-ring flex w-full min-w-0 items-center gap-3 border-0 rounded-control bg-subtle p-3 text-left cursor-pointer hover:bg-accent-subtle disabled:cursor-default disabled:opacity-60"
            @click="selected = item"
          >
            <img :src="wslImage" class="w-11 h-10 shrink-0 object-contain select-none" alt="" draggable="false">
            <span class="grid flex-1 min-w-0 gap-1">
              <strong class="text-[14px] text-fg font-600 [overflow-wrap:anywhere]">{{ item.name }}</strong>
              <span class="text-xs text-muted">WSL 2 · Linux</span>
            </span>
            <span class="flex shrink-0 items-center gap-1 text-[13px] text-accent-text">
              {{ t('connectionRuntime.wsl.join') }}
              <DesktopIcon :component="ChevronRight16Regular" :size="16" />
            </span>
          </button>
        </div>
      </template>
    </div>
    <template #footer>
      <div class="flex flex-wrap items-center justify-end gap-2">
        <ConnectionWslRescan v-if="wslSupported" class="mr-auto" quaternary :state="state" :language="language" />
        <NButton @click="emit('close')">
          {{ t(choices.length ? 'common.cancel' : 'common.close') }}
        </NButton>
      </div>
    </template>
  </ContentWindowModal>
</template>
