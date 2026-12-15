<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NSpin, NStep, NSteps } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'
import { useSshImport } from '../../state/useSshImport'

const props = defineProps<{ language: BuddyLocale, host: SshHostOption }>()
const emit = defineEmits<{ finish: [added: boolean] }>()
const { t } = useBuddyI18n(() => props.language)
const { state, failure, canCancel, canceling, start, decide } = useSshImport(props.host.alias, added => emit('finish', added))
const step = computed(() => {
  if (state.value.stage === 'connecting')
    return 1
  return state.value.stage === 'verifying' || state.value.stage === 'saving' ? 3 : 2
})
</script>

<template>
  <ContentWindowModal
    show preset="card" :title="t('desktop.ssh.importTitle')" :style="{ width: 'min(576px, calc(100vw - 32px))' }"
    :mask-closable="false" :closable="canCancel" :close-on-esc="canCancel" @update:show="!$event && decide('cancel')"
  >
    <div class="grid gap-5 min-w-0">
      <div class="flex min-w-0 items-center gap-3">
        <span class="grid h-10 w-10 shrink-0 place-items-center rounded-control bg-accent-subtle text-accent-text">
          <DesktopIcon :component="SshHostIcon" :size="23" />
        </span>
        <div class="grid min-w-0 gap-0.5">
          <strong class="text-[15px] font-600 text-strong [overflow-wrap:anywhere]">{{ host.alias }}</strong>
          <span v-if="host.address" class="text-[13px] text-muted [overflow-wrap:anywhere]">{{ host.address }}</span>
        </div>
      </div>
      <NSteps size="small" :current="step" :status="failure ? 'error' : 'process'">
        <NStep :title="t('desktop.ssh.step.connect')" />
        <NStep :title="t('desktop.ssh.step.runtime')" />
        <NStep :title="t('desktop.ssh.step.verify')" />
      </NSteps>
      <div aria-live="polite" class="grid min-w-0 gap-3 rounded-control bg-subtle p-4 text-[13px]">
        <p v-if="failure" role="alert" class="m-0 text-danger">
          {{ t(failure === 'saveFailed' ? 'desktop.ssh.saveFailed' : `desktop.ssh.error.${failure}`) }}
        </p>
        <template v-else-if="state.stage === 'confirm'">
          <strong class="text-fg font-600">{{ t('desktop.ssh.confirmInstall') }}</strong>
          <dl class="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-muted">
            <dt>{{ t('desktop.ssh.account') }}</dt>
            <dd class="m-0 justify-self-start text-fg [overflow-wrap:anywhere]">
              {{ state.user }}
            </dd>
            <dt>{{ t('desktop.ssh.package') }}</dt>
            <dd class="m-0 text-fg">
              {{ state.version }} · {{ state.target }} · {{ formatFileSize(state.size) }}
            </dd>
            <dt>{{ t('desktop.ssh.location') }}</dt>
            <dd class="m-0 text-fg font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
              {{ state.location }}
            </dd>
          </dl>
        </template>
        <div v-else class="flex items-center gap-2 text-muted" role="status">
          <NSpin :size="16" />
          {{ t(`desktop.ssh.${state.stage}`) }}
        </div>
      </div>
    </div>
    <template #footer>
      <div class="flex justify-end gap-2">
        <NButton :disabled="!canCancel" :loading="canceling" @click="decide('cancel')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton v-if="failure" type="primary" @click="start">
          {{ t('desktop.wsl.retry') }}
        </NButton>
        <NButton v-else-if="state.stage === 'confirm'" type="primary" :disabled="canceling" @click="decide('install')">
          {{ t('desktop.ssh.install') }}
        </NButton>
      </div>
    </template>
  </ContentWindowModal>
</template>
