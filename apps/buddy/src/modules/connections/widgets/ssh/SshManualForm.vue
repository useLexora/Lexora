<script setup lang="ts">
import type { SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import type { ManualSshHost } from '@buddy-shared/spaces/sshPassword'
import type { InputInst } from 'naive-ui'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { sshAddress, sshAddressSchema, sshNameSchema, sshPasswordSchema, sshUserSchema } from '@buddy-shared/spaces/sshPassword'
import { NInput, NSwitch } from 'naive-ui'
import { nextTick, onMounted, onScopeDispose, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { passwordInputProps } from '@/shared/ui/browser/passwordActions'

const props = defineProps<{ language: BuddyLocale, hosts: SshHost[], copy?: ManualSshHost }>()
const { t } = useBuddyI18n(() => props.language)
const name = shallowRef(props.copy ? `${props.copy.name.slice(0, 34)}-2` : '')
const hostname = shallowRef(props.copy?.hostname ?? '')
const port = shallowRef(String(props.copy?.port ?? 22))
const user = shallowRef(props.copy?.user ?? '')
const password = shallowRef('')
const remember = shallowRef(true)
const nameField = useTemplateRef<InputInst>('nameField')
const addressField = useTemplateRef<InputInst>('addressField')
const portField = useTemplateRef<InputInst>('portField')
const userField = useTemplateRef<InputInst>('userField')
const secretField = useTemplateRef<InputInst>('secretField')
const error = shallowRef<BuddyI18nKey>()

function invalid(key: BuddyI18nKey, field: InputInst | null) {
  error.value = key
  field?.focus()
}
function validate() {
  const title = sshNameSchema.safeParse(name.value)
  const address = sshAddressSchema.safeParse(hostname.value)
  const account = sshUserSchema.safeParse(user.value)
  if (!title.success)
    return invalid('connectionSsh.invalidName', nameField.value)
  if (!address.success)
    return invalid('connectionSsh.invalidHost', addressField.value)
  if (!/^\d+$/.test(port.value) || +port.value < 1 || +port.value > 65535)
    return invalid('connectionSsh.invalidPort', portField.value)
  if (!account.success)
    return invalid('connectionSsh.invalidUser', userField.value)
  if (!sshPasswordSchema.safeParse(password.value).success)
    return invalid('connectionSsh.invalidPassword', secretField.value)
  const host = { name: title.data, hostname: address.data, port: +port.value, user: account.data }
  if (props.hosts.some(entry => (entry.name ?? entry.alias).toLowerCase() === host.name.toLowerCase()))
    return invalid('connectionSsh.duplicate', nameField.value)
  if (props.hosts.some(entry => entry.manual && entry.address === sshAddress(host)))
    return invalid('connectionSsh.duplicate', addressField.value)
  error.value = undefined
  return { ...host, remember: remember.value }
}
function takePassword() {
  const secret = password.value
  password.value = ''
  return secret
}
onMounted(() => nextTick(() => nameField.value?.focus()))
onScopeDispose(takePassword)
defineExpose({ validate, takePassword, remember })
</script>

<template>
  <div class="grid content-between gap-3 text-[13px] leading-5 text-fg" @input="error = undefined">
    <label class="grid gap-1.5">
      {{ t('connectionSsh.name') }}
      <NInput ref="nameField" v-model:value="name" :maxlength="36" :input-props="passwordInputProps" :placeholder="t('connectionSsh.nameHint')" />
    </label>
    <div class="grid grid-cols-[minmax(0,1fr)_93px] gap-3.5">
      <label class="grid min-w-0 gap-1.5">
        {{ t('connectionSsh.address') }}
        <NInput ref="addressField" v-model:value="hostname" :maxlength="253" :input-props="passwordInputProps" :placeholder="t('connectionSsh.addressHint')" />
      </label>
      <label class="grid gap-1.5">
        {{ t('connectionSsh.port') }}
        <NInput ref="portField" v-model:value="port" :maxlength="5" :input-props="{ ...passwordInputProps, inputmode: 'numeric' }" placeholder="22" />
      </label>
    </div>
    <label class="grid gap-1.5">
      {{ t('connectionSsh.user') }}
      <NInput ref="userField" v-model:value="user" :maxlength="48" :input-props="passwordInputProps" :placeholder="t('connectionSsh.userHint')" />
    </label>
    <label class="grid gap-1.5">
      {{ t('connectionSsh.password') }}
      <NInput ref="secretField" v-model:value="password" type="password" show-password-on="click" :input-props="passwordInputProps" placeholder="" />
    </label>
    <div class="flex items-center justify-between gap-2">
      <span>{{ t('connectionSsh.remember') }}</span>
      <NSwitch v-model:value="remember" :round="false" :aria-label="t('connectionSsh.remember')" />
    </div>
    <p v-if="error" role="alert" class="m-0 text-danger">
      {{ t(error) }}
    </p>
  </div>
</template>
