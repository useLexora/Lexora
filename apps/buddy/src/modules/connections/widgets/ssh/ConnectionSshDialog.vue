<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { ManualSshHost, SshProtection } from '@buddy-shared/spaces/sshPassword'
import type { SshHostsState } from '../../state/useSshHosts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { sshAddress } from '@buddy-shared/spaces/sshPassword'
import { ArrowImport20Regular, Edit20Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import ssh from '../../assets/ssh.webp'
import { sshError } from '../../state/useSshHosts'
import { useSshImport } from '../../state/useSshImport'
import ConnectionOpenSshPicker from './ConnectionOpenSshPicker.vue'
import SshManualForm from './SshManualForm.vue'
import SshProtectionFields from './SshProtectionFields.vue'

const props = defineProps<{ language: BuddyLocale, state: SshHostsState, copy?: ManualSshHost }>()
const emit = defineEmits<{ close: [], added: [host: SshHostOption] }>()
const { t } = useBuddyI18n(() => props.language)
const summary = shallowRef<SshHostOption>()
const { stage, failure, canCancel, canceling, start, decide } = useSshImport(alias => emit('added', { ...summary.value, alias }), () => {
  if (failure.value === 'unconfirmed')
    void props.state.refresh()
  emit('close')
})
const id = useId()
const tabs = [
  { key: 'manual', icon: Edit20Regular },
  { key: 'import', icon: ArrowImport20Regular },
] as const
const source = shallowRef(0)
const triedImport = shallowRef(false)
const selected = shallowRef<SshHostOption>()
const form = useTemplateRef('manualForm')
const protection = shallowRef<SshProtection>()
const title = computed(() => {
  if (stage.value?.stage === 'trust')
    return t('connectionSsh.trust')
  if (stage.value && !['scan', 'connecting'].includes(stage.value.stage))
    return t('connectionSsh.prepare')
  return t('connections.addSsh')
})
const back = computed(() => !!failure.value || stage.value?.stage === 'trust')

function choose(index: number) {
  source.value = index
  if (index === 1)
    triedImport.value = true
}
function switchTab(event: KeyboardEvent) {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key))
    return
  event.preventDefault()
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - source.value
  choose(index)
  document.getElementById(`${id}-tab-${index}`)?.focus()
}
function submit() {
  if (canceling.value || failure.value)
    return
  if (!stage.value) {
    if (source.value === 1) {
      if (selected.value) {
        summary.value = selected.value
        void start(selected.value.alias)
      }
      return
    }
    const host = form.value?.validate()
    if (host) {
      summary.value = { alias: host.name, address: sshAddress(host) }
      void start(host)
    }
  }
  else if (stage.value.stage === 'trust') {
    const password = form.value?.takePassword()
    if (password)
      void decide({ action: 'trust', password })
  }
  else if (stage.value.stage === 'confirm') {
    void decide('install')
  }
  else if (stage.value.stage === 'protect' && protection.value) {
    void decide({ action: 'protect', protection: protection.value })
  }
}
</script>

<template>
  <ContentWindowModal
    show preset="card" class="connection-ssh-dialog w-[min(508px,calc(100vw-2rem))]" :mask-closable="false" :closable="canCancel || !!failure"
    :close-on-esc="canCancel || !!failure" :auto-focus="false" @update:show="!$event && decide('cancel')"
  >
    <template #header>
      <div class="flex items-center gap-2 text-lg font-600 text-strong">
        {{ title }} <DesktopExperimentalTag v-if="!stage" :language="language" />
      </div>
    </template>
    <form class="min-w-0" @submit.prevent="submit">
      <div v-show="!stage" class="grid gap-5">
        <div role="tablist" :aria-label="t('connectionSsh.source')" class="grid grid-cols-2 rounded-menu bg-subtle p-1" @keydown="switchTab">
          <button
            v-for="(tab, index) in tabs" :id="`${id}-tab-${index}`" :key="tab.key" type="button" role="tab" :aria-selected="source === index" :aria-controls="`${id}-panel-${index}`" :tabindex="source === index ? 0 : -1"
            class="ui-focus-ring transition-state-colors inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-control border-0 px-2 text-[13px]"
            :class="source === index ? 'bg-raised text-accent-text font-600 shadow-sm' : 'bg-transparent text-muted hover:text-fg'" @click="choose(index)"
          >
            <DesktopIcon :component="tab.icon" :size="17" />{{ t(`connectionSsh.${tab.key}`) }}
          </button>
        </div>
        <div class="h-[348px] min-w-0">
          <section v-show="source === 0" :id="`${id}-panel-0`" role="tabpanel" :aria-labelledby="`${id}-tab-0`" class="h-full min-w-0 -mx-0.5 overflow-y-auto overscroll-contain px-0.5">
            <SshManualForm ref="manualForm" class="min-h-full" :hosts="state.hosts.value" :language="language" :copy="copy" />
          </section>
          <section v-show="source === 1" :id="`${id}-panel-1`" role="tabpanel" :aria-labelledby="`${id}-tab-1`" class="h-full min-w-0">
            <ConnectionOpenSshPicker v-if="triedImport" v-model="selected" :language="language" />
          </section>
        </div>
      </div>
      <section v-if="stage && summary" aria-live="polite" class="grid min-w-0 gap-4 text-[13px] leading-5 [overflow-wrap:anywhere]">
        <div class="flex min-w-0 items-center gap-3">
          <img :src="ssh" class="h-11 w-14 object-contain" alt="" draggable="false">
          <div class="grid min-w-0 gap-1">
            <strong class="text-[15px] font-600 text-strong">{{ summary.alias }}</strong>
            <span v-if="summary.address" class="text-muted">{{ summary.address }}</span>
          </div>
        </div>
        <p v-if="failure" role="alert" class="m-0 text-danger">
          {{ t(sshError(failure)) }}
        </p>
        <template v-else-if="stage.stage === 'trust'">
          <p class="m-0">
            {{ t('connectionSsh.verify') }}
          </p>
          <div class="grid gap-1.5 rounded-control bg-subtle p-3">
            <span class="text-muted">{{ stage.type }}</span>
            <code class="select-text break-all text-[13px] font-mono">{{ stage.fingerprint }}</code>
          </div>
        </template>
        <template v-else-if="stage.stage === 'confirm'">
          <strong>{{ t('desktop.ssh.confirmInstall') }}</strong>
          <dl class="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-control bg-subtle p-3 text-muted">
            <dt>{{ t('desktop.ssh.account') }}</dt><dd class="m-0 text-fg">
              {{ stage.user }}
            </dd>
            <dt>{{ t('desktop.ssh.package') }}</dt><dd class="m-0 text-fg">
              {{ stage.version }} · {{ stage.target }} · {{ formatFileSize(stage.size) }}
            </dd>
            <dt>{{ t('desktop.ssh.location') }}</dt><dd class="m-0 text-fg font-mono text-xs">
              {{ stage.location }}
            </dd>
          </dl>
        </template>
        <template v-else-if="stage.stage === 'protect'">
          <span class="text-muted">{{ t('connectionSsh.protect') }}</span>
          <SshProtectionFields v-model="protection" :language="language" :configured="stage.configured" />
          <p v-if="stage.failure" role="alert" class="m-0 text-danger">
            {{ t(sshError(stage.failure)) }}
          </p>
        </template>
        <div v-else role="status" class="flex items-center gap-2 text-muted">
          <NSpin :size="16" /> {{ t(stage.stage === 'scan' ? 'connectionSsh.scan' : `desktop.ssh.${stage.stage}`) }}
        </div>
      </section>
      <footer class="mt-6 flex justify-end gap-2 border-t border-t-solid border-t-border pt-4.5">
        <NButton v-if="back && failure !== 'unconfirmed'" :loading="canceling" @click="decide('cancel', true)">
          {{ t('connectionSsh.back') }}
        </NButton>
        <NButton v-else-if="!back" :disabled="!canCancel" :loading="canceling" @click="decide('cancel')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton v-if="!stage" attr-type="submit" type="primary" class="min-w-21" :disabled="source === 1 && !selected">
          {{ t(source ? 'connectionSsh.submitImport' : 'connectionSsh.next') }}
        </NButton>
        <NButton v-else-if="failure" type="primary" @click="decide('cancel')">
          {{ t('common.close') }}
        </NButton>
        <NButton v-else-if="stage.stage === 'trust'" type="primary" :disabled="canceling" @click="submit">
          {{ t('connectionSsh.connect') }}
        </NButton>
        <NButton v-else-if="stage.stage === 'confirm'" type="primary" :disabled="canceling" @click="submit">
          {{ t('desktop.ssh.install') }}
        </NButton>
        <NButton v-else-if="stage.stage === 'protect'" attr-type="submit" type="primary" :disabled="!protection || canceling">
          {{ t('connectionSsh.addAndSave') }}
        </NButton>
      </footer>
    </form>
  </ContentWindowModal>
</template>

<style scoped lang="scss">
.connection-ssh-dialog {
  max-height: calc(100vh - 32px);
  overflow-y: auto;
}
</style>
