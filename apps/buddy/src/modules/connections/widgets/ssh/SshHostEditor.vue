<script setup lang="ts">
import type { SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import type { SshProtection } from '@buddy-shared/spaces/sshPassword'
import type { SshHostsState } from '../../state/useSshHosts'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { sshNameSchema, sshPasswordSchema } from '@buddy-shared/spaces/sshPassword'
import { NButton, NInput, NSpin } from 'naive-ui'
import { computed, onMounted, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { passwordInputProps } from '@/shared/ui/browser/passwordActions'
import { sshError } from '../../state/useSshHosts'
import SshProtectionFields from './SshProtectionFields.vue'

const props = defineProps<{ language: BuddyLocale, host: SshHost, state: SshHostsState, mode: 'edit' | 'password' | 'remove' }>()
const emit = defineEmits<{ close: [], removed: [], copy: [] }>()
const { t } = useBuddyI18n(() => props.language)
const displayName = computed(() => props.host.name ?? props.host.alias)
const name = shallowRef(displayName.value)
const configured = shallowRef<boolean>()
const password = shallowRef('')
const deleting = shallowRef(false)
const protection = shallowRef<SshProtection>()
const error = shallowRef<BuddyI18nKey>()
const busy = computed(() => props.state.pending.has(props.host.alias))
const needsLock = computed(() => props.mode === 'password' || (props.mode === 'remove' && props.host.passwordSaved))
const title = computed(() => {
  if (props.mode === 'remove')
    return t('connectionSsh.confirmRemove', { name: displayName.value })
  if (props.mode === 'edit')
    return t('connectionSsh.edit')
  if (deleting.value)
    return t('connectionSsh.delete')
  return t(props.host.passwordSaved ? 'connectionSsh.change' : 'desktop.browser.pwSave')
})
const ready = computed(() => !busy.value && (!needsLock.value || !!protection.value) && (props.mode !== 'password' || deleting.value || sshPasswordSchema.safeParse(password.value).success))

onMounted(async () => {
  if (!needsLock.value)
    return
  try {
    configured.value = props.host.passwordSaved || await requireDesktopApi().app.ssh.passwordConfigured()
  }
  catch {
    error.value = 'desktop.browser.pwUnavailable'
  }
})
onScopeDispose(() => {
  password.value = ''
  protection.value = undefined
})

async function save() {
  if (!ready.value)
    return
  const { alias } = props.host
  error.value = undefined
  let result
  if (props.mode === 'edit') {
    const title = sshNameSchema.safeParse(name.value)
    if (!title.success) {
      error.value = 'connectionSsh.invalidName'
      return
    }
    result = await props.state.change({ action: 'rename', alias, name: title.data })
  }
  else if (props.mode === 'remove') {
    result = await props.state.update(props.host, 'remove', protection.value)
  }
  else if (protection.value) {
    result = await props.state.change(deleting.value
      ? { action: 'delete', alias, protection: protection.value }
      : { action: 'save', alias, password: password.value, protection: protection.value })
  }
  else {
    return
  }
  if (result) {
    error.value = sshError(result)
    return
  }
  if (props.mode === 'remove')
    emit('removed')
  else
    emit('close')
}
</script>

<template>
  <ContentWindowModal show preset="card" class="w-[min(464px,calc(100vw-2rem))] max-h-[calc(100vh-32px)] overflow-y-auto" :title="title" :mask-closable="false" :closable="!busy" :close-on-esc="!busy" @update:show="!$event && emit('close')">
    <form class="grid min-w-0 gap-4 text-[13px] leading-5 [overflow-wrap:anywhere]" @submit.prevent="save">
      <template v-if="mode === 'edit' && host.manual">
        <label class="grid gap-1.5">
          {{ t('connectionSsh.name') }}
          <NInput v-model:value="name" :disabled="busy" :maxlength="36" :input-props="passwordInputProps" :placeholder="t('connectionSsh.nameHint')" />
        </label>
        <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-control bg-subtle p-3 text-muted">
          <dt>{{ t('connectionSsh.address') }}</dt><dd class="m-0 text-right text-fg">
            {{ host.manual.hostname }}
          </dd>
          <dt>{{ t('connectionSsh.port') }}</dt><dd class="m-0 text-right text-fg">
            {{ host.manual.port }}
          </dd>
          <dt>{{ t('connectionSsh.user') }}</dt><dd class="m-0 text-right text-fg">
            {{ host.manual.user }}
          </dd>
        </dl>
        <p class="m-0 text-muted">
          {{ t('connectionSsh.editHint') }}
        </p>
      </template>
      <p v-else-if="mode === 'remove'" class="m-0">
        {{ t('connectionSsh.removeHint') }} <span v-if="host.manual">{{ t('connectionSsh.permanent') }}</span> <span v-if="host.passwordSaved">{{ t('connectionSsh.removeSaved') }}</span>
      </p>
      <template v-else>
        <div class="grid gap-1">
          <strong>{{ displayName }}</strong><span class="text-muted">{{ host.address }}</span>
        </div>
        <p class="m-0 text-muted">
          {{ t(deleting ? 'connectionSsh.deleteHint' : host.passwordSaved ? 'connectionSsh.changeHint' : 'connectionSsh.protect') }}
        </p>
        <label v-if="!deleting" class="grid gap-1.5">
          {{ t('connectionSsh.password') }}
          <NInput v-model:value="password" type="password" show-password-on="click" :disabled="busy" :input-props="passwordInputProps" placeholder="" />
        </label>
      </template>
      <template v-if="needsLock">
        <SshProtectionFields v-if="configured !== undefined" v-model="protection" :configured="configured" :disabled="busy" :language="language" />
        <NSpin v-else-if="!error" :size="16" />
      </template>
      <p v-if="error" role="alert" class="m-0 text-danger">
        {{ t(error) }}
      </p>
      <footer class="mt-1 flex flex-wrap items-center justify-end gap-2">
        <NButton v-if="mode === 'edit'" class="mr-auto" type="primary" text :disabled="busy" @click="emit('copy')">
          {{ t('connectionSsh.copy') }}
        </NButton>
        <NButton v-if="mode === 'password' && host.passwordSaved && !deleting" class="mr-auto" type="error" text :disabled="busy" @click="deleting = true; password = ''; error = undefined">
          {{ t('connectionSsh.delete') }}
        </NButton>
        <NButton :disabled="busy" @click="emit('close')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton attr-type="submit" :loading="busy" :disabled="!ready" :type="mode === 'remove' || deleting ? 'error' : 'primary'">
          {{ t(mode === 'remove' ? 'connectionSsh.remove' : deleting ? 'connectionSsh.delete' : 'common.save') }}
        </NButton>
      </footer>
    </form>
  </ContentWindowModal>
</template>
