<script setup lang="ts">
import type { SshConnectionError } from '@buddy-shared/spaces/linuxWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { sshPasswordSchema } from '@buddy-shared/spaces/sshPassword'
import { NButton, NInput } from 'naive-ui'
import { onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { passwordInputProps } from '@/shared/ui/browser/passwordActions'

const props = defineProps<{
  alias: string
  name: string
  language: BuddyLocale
  test?: (password: string) => Promise<SshConnectionError | null>
}>()
const emit = defineEmits<{ close: [], connected: [] }>()
const { t } = useBuddyI18n(() => props.language)
const password = shallowRef('')
const issue = shallowRef<SshConnectionError>()
const busy = shallowRef(false)

async function submit() {
  if (busy.value || !sshPasswordSchema.safeParse(password.value).success)
    return
  const alias = props.alias
  busy.value = true
  issue.value = undefined
  try {
    const result = await (props.test ? props.test(password.value) : requireDesktopApi().app.ssh.test(alias, password.value))
    if (alias !== props.alias)
      return
    if (result)
      issue.value = result
    else
      emit('connected')
  }
  catch {
    issue.value = 'connection'
  }
  finally {
    password.value = ''
    busy.value = false
  }
}
onScopeDispose(() => {
  password.value = ''
})
</script>

<template>
  <ContentWindowModal show preset="card" class="w-[min(440px,calc(100vw-2rem))]" :title="t('connectionSsh.login', { name })" :mask-closable="false" :closable="!busy" :close-on-esc="!busy" @update:show="!$event && emit('close')">
    <form class="grid gap-4 text-[13px]" @submit.prevent="submit">
      <label class="grid gap-1.5">
        {{ t('connectionSsh.password') }}
        <NInput v-model:value="password" type="password" show-password-on="click" :disabled="busy" :input-props="passwordInputProps" placeholder="" />
      </label>
      <p class="m-0 text-muted">
        {{ t('connectionSsh.session') }}
      </p>
      <p v-if="issue" role="alert" class="m-0 text-danger">
        {{ t(`desktop.ssh.error.${issue}`) }}
      </p>
      <footer class="flex justify-end gap-2">
        <NButton :disabled="busy" @click="emit('close')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton attr-type="submit" type="primary" :loading="busy" :disabled="!sshPasswordSchema.safeParse(password).success || busy">
          {{ t(test ? 'desktop.ssh.test' : 'desktop.wsl.reconnect') }}
        </NButton>
      </footer>
    </form>
  </ContentWindowModal>
</template>
