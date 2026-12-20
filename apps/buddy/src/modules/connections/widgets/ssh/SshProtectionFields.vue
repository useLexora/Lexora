<script setup lang="ts">
import type { SshProtection } from '@buddy-shared/spaces/sshPassword'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NInput } from 'naive-ui'
import { onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { passwordInputProps } from '@/shared/ui/browser/passwordActions'

const props = defineProps<{ language: BuddyLocale, configured: boolean, disabled?: boolean }>()
const protection = defineModel<SshProtection>()
const { t } = useBuddyI18n(() => props.language)
const passphrase = shallowRef('')
const confirm = shallowRef('')
watch([passphrase, confirm, () => props.configured], ([password, repeated, configured]) => {
  protection.value = password.length >= 8 && (configured || password === repeated)
    ? { passphrase: password, create: !configured }
    : undefined
}, { flush: 'sync' })
onScopeDispose(() => {
  passphrase.value = confirm.value = ''
  protection.value = undefined
})
</script>

<template>
  <div class="grid gap-3 text-[13px]">
    <label class="grid gap-1.5">
      {{ t(configured ? 'desktop.browser.pwLock' : 'desktop.browser.pwCreateLock') }}
      <NInput v-model:value="passphrase" type="password" :disabled="disabled" :maxlength="256" :input-props="passwordInputProps" placeholder="" />
    </label>
    <template v-if="!configured">
      <label class="grid gap-1.5">
        {{ t('desktop.browser.pwConfirm') }}
        <NInput v-model:value="confirm" type="password" :disabled="disabled" :maxlength="256" :input-props="passwordInputProps" placeholder="" />
      </label>
      <span class="text-xs" :class="confirm && confirm !== passphrase ? 'text-danger' : 'text-muted'">{{ t(confirm && confirm !== passphrase ? 'desktop.browser.pwMismatch' : 'desktop.browser.pwLockHint') }}</span>
    </template>
  </div>
</template>
