<script setup lang="ts">
import type { SshHost, SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { SshHostsState } from '../../state/useSshHosts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Edit20Regular, Key20Regular, PlugConnected20Regular } from '@vicons/fluent'
import { NButton, NSwitch, useMessage } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshSessionDialog from '@/shared/ui/ssh/SshSessionDialog.vue'
import ssh from '../../assets/ssh.webp'
import { sshError } from '../../state/useSshHosts'
import ConnectionSshDialog from './ConnectionSshDialog.vue'
import SshHostEditor from './SshHostEditor.vue'

const props = defineProps<{ host: SshHost, state: SshHostsState, language: BuddyLocale }>()
const emit = defineEmits<{ removed: [], added: [host: SshHostOption] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const mode = shallowRef<'edit' | 'remove' | 'password' | 'test' | 'copy'>()
const name = computed(() => props.host.name ?? props.host.alias)
const pending = computed(() => props.state.pending.get(props.host.alias))
const disabled = computed(() => !!pending.value || props.state.listing.value || props.state.listFailed.value)
const result = computed(() => pending.value === 'test' ? undefined : props.state.results.get(props.host.alias))
const testedAt = computed(() => result.value && new Date(result.value.testedAt))
const testTime = computed(() => testedAt.value?.toLocaleString(props.language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
const error = computed(() => {
  if (props.state.listFailed.value)
    return t('desktop.ssh.listFailed')
  if (!props.host.available)
    return t('desktop.ssh.missing')
  if (result.value?.issue)
    return t(sshError(result.value.issue))
  return undefined
})
const status = computed(() => {
  if (pending.value === 'test')
    return t('connections.testing')
  if (error.value)
    return t('connections.failed')
  if (result.value)
    return t('desktop.ssh.connected')
  return t(props.host.enabled ? 'connections.untested' : 'connections.disabled')
})
const canToggle = computed(() => !disabled.value && (props.host.available || props.host.enabled))
watch(() => props.host.alias, () => {
  mode.value = undefined
})

async function toggle(enabled: boolean) {
  const issue = await props.state.update(props.host, enabled ? 'enable' : 'disable')
  if (issue)
    message.error(t(sshError(issue)))
}

function test() {
  if (props.host.manual && !props.host.passwordSaved)
    mode.value = 'test'
  else
    void props.state.test(props.host)
}
function added(host: SshHostOption) {
  mode.value = undefined
  emit('added', host)
}
</script>

<template>
  <div class="grid min-w-0 gap-5 text-[13px] [overflow-wrap:anywhere]">
    <div class="flex min-w-0 flex-col items-center gap-2 text-center">
      <img :src="ssh" class="h-24 w-30 object-contain" alt="" draggable="false">
      <h3 class="m-0 text-lg font-600 text-strong">
        {{ name }}
      </h3>
      <span v-if="host.address" class="select-text text-muted">{{ host.address }}</span>
    </div>
    <dl class="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-3 text-muted">
      <dt>{{ t('connectionSsh.system') }}</dt>
      <dd class="m-0 text-right text-fg">
        {{ host.target ? `Linux ${host.target.slice(6)}` : 'Linux' }}
      </dd>
      <dt>{{ t(result ? 'connectionSsh.lastTest' : 'connectionSsh.status') }}</dt>
      <dd role="status" class="m-0 flex flex-wrap items-baseline justify-end gap-x-2 text-right" :class="error ? 'text-danger' : result && host.enabled ? 'text-success' : 'text-fg'">
        {{ status }}
        <time v-if="testedAt" class="text-xs text-muted tabular-nums" :datetime="testedAt.toISOString()">{{ testTime }}</time>
      </dd>
      <dt>{{ t('connectionSsh.auth') }}</dt>
      <dd class="m-0 text-right text-fg">
        {{ t(host.manual ? 'connectionSsh.password' : 'connectionSsh.config') }}
      </dd>
      <template v-if="host.fingerprint">
        <dt>{{ t('connectionSsh.fingerprint') }}</dt>
        <dd class="m-0 select-text break-all text-right font-mono text-xs text-fg">
          {{ host.fingerprint }}
        </dd>
      </template>
    </dl>
    <p v-if="error && mode !== 'test'" role="alert" class="m-0 text-danger">
      {{ error }}
    </p>
    <div v-if="host.manual" class="flex flex-wrap items-center gap-2 rounded-control bg-subtle px-3 py-2.5">
      <DesktopIcon :component="Key20Regular" :size="17" class="text-muted" />
      <span class="flex-1">{{ t(host.passwordSaved ? 'connectionSsh.saved' : 'connectionSsh.unsaved') }}</span>
      <NButton size="small" type="primary" text :disabled="disabled" @click="mode = 'password'">
        {{ t(host.passwordSaved ? 'connectionSsh.manage' : 'desktop.browser.pwSave') }}
      </NButton>
    </div>
    <div class="flex items-center justify-between gap-3">
      <div class="grid gap-1">
        <span class="font-550 text-fg">{{ t('connectionSsh.enable') }}</span>
        <span class="text-xs text-muted">{{ t('connectionSsh.pause') }}</span>
      </div>
      <NSwitch :round="false" :value="host.enabled" :disabled="!canToggle" :aria-disabled="!canToggle" :aria-label="t('connectionSsh.enable')" @update:value="toggle" />
    </div>
    <div class="grid gap-2.5">
      <NButton block type="primary" :disabled="disabled || !host.available" :loading="pending === 'test'" @click="test">
        <template #icon>
          <DesktopIcon :component="PlugConnected20Regular" />
        </template>
        {{ t('desktop.ssh.test') }}
      </NButton>
      <NButton v-if="host.manual" block :disabled="disabled" @click="mode = 'edit'">
        <template #icon>
          <DesktopIcon :component="Edit20Regular" />
        </template>
        {{ t('connectionSsh.edit') }}
      </NButton>
      <NButton block type="error" secondary :disabled="disabled" @click="mode = 'remove'">
        {{ t('connectionSsh.remove') }}
      </NButton>
      <p v-if="!host.manual" class="m-0 text-xs text-muted">
        {{ t('connectionSsh.configHint') }}
      </p>
    </div>
    <SshSessionDialog v-if="mode === 'test'" :key="host.alias" :alias="host.alias" :name="name" :language="language" :test="password => state.test(host, password)" @close="mode = undefined" @connected="mode = undefined" />
    <ConnectionSshDialog v-else-if="mode === 'copy'" :state="state" :copy="host.manual" :language="language" @close="mode = undefined" @added="added" />
    <SshHostEditor v-else-if="mode" :key="host.alias" :mode="mode" :host="host" :language="language" :state="state" @close="mode = undefined" @copy="mode = 'copy'" @removed="emit('removed')" />
  </div>
</template>
