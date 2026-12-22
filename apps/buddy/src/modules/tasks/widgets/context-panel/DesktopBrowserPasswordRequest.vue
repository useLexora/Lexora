<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserCertificateInteraction } from '@buddy-shared/browser/browserInteraction'
import type { BrowserPasswordSettings, PasswordReply, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NCheckbox, NInput, NScrollbar, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { passwordError, passwordInputProps } from '@/shared/ui/browser/passwordActions'

const props = defineProps<{
  api?: Pick<DesktopBrowserApi, 'respondToPassword' | 'passwords'>
  certificate?: BrowserCertificateInteraction
  privateMode?: boolean
  sessionId: string
  request: NonNullable<DesktopBrowserState['passwordRequest']>
  language: BuddyLocale
}>()
const api = props.api ?? useTaskEnvironment().browser
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const input = useTemplateRef<InputInst>('input')
const inputId = useId()
const inputProps = {
  'id': inputId,
  'aria-describedby': `${inputId}-hint`,
  'data-testid': 'browser-password-input',
  'autocomplete': 'off',
  'maxlength': 4096,
  'autocapitalize': 'off',
  'autocorrect': 'off',
  'spellcheck': false,
}
const hasPassword = shallowRef(false)
const action = shallowRef<'submit' | 'cancel' | 'closed'>()
const settings = shallowRef<BrowserPasswordSettings>()
const accounts = shallowRef<SavedAccount[]>([])
const username = shallowRef('')
const passphrase = shallowRef('')
const confirm = shallowRef('')
const save = shallowRef(false)
const existing = computed(() => accounts.value.find(item => item.username === username.value.trim()))
const canSave = computed(() => settings.value?.enabled)
const ready = computed(() => hasPassword.value && (!save.value
  || (!!username.value.trim() && passphrase.value.length >= 8 && (settings.value?.configured || passphrase.value === confirm.value))))
onMounted(async () => {
  if (props.privateMode || props.certificate || !props.request.origin.startsWith('https:') || !api.passwords)
    return
  try {
    const [preferences, entries] = await Promise.all([
      api.passwords.settings(),
      api.passwords.list(props.request.origin),
    ])
    settings.value = preferences
    accounts.value = entries
  }
  catch {
    settings.value = undefined
  }
})

async function submitSaved(reply: PasswordReply) {
  if (action.value)
    return
  action.value = 'submit'
  try {
    const result = await api.passwords.respond(reply)
    if (result !== 'ok')
      message.warning(t(passwordError(result)))
    if (result === 'ok' || result === 'expired' || result === 'not-saved') {
      clearInput()
      action.value = 'closed'
    }
    else {
      action.value = undefined
    }
  }
  catch {
    action.value = undefined
    message.error(t('desktop.browser.pwError'))
  }
}

function clearInput() {
  passphrase.value = confirm.value = ''
  if (input.value?.inputElRef)
    input.value.inputElRef.value = ''
  input.value?.clear()
}
onBeforeUnmount(clearInput)

async function respond(choice: 'submit' | 'cancel') {
  const field = input.value?.inputElRef
  if (!field || action.value || (choice === 'submit' && (!field.value || !ready.value)))
    return
  if (choice === 'submit' && canSave.value && save.value) {
    const request = { sessionId: props.sessionId, requestId: props.request.id, password: field.value }
    return submitSaved({ ...request, choice: 'save', username: username.value, passphrase: passphrase.value, id: existing.value?.id })
  }
  action.value = choice
  const password = choice === 'submit' ? field.value : null
  clearInput()
  try {
    const accepted = await api.respondToPassword(props.sessionId, props.request.id, password)
    if (!input.value)
      return
    action.value = 'closed'
    if (!accepted)
      message.warning(t('desktop.context.browserPasswordExpired'))
  }
  catch {
    if (!input.value)
      return
    action.value = undefined
    message.error(t(choice === 'cancel' ? 'desktop.context.browserPasswordCancelFailed' : 'desktop.context.browserPasswordFailed'))
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented || event.repeat)
    return
  if (event.key !== 'Escape' && !(event.key === 'Enter' && event.target === input.value?.inputElRef))
    return
  event.preventDefault()
  event.stopPropagation()
  void respond(event.key === 'Escape' ? 'cancel' : 'submit')
}
</script>

<template>
  <div
    v-if="action !== 'closed'"
    class="desktop-browser-password-request grid w-full min-w-0 flex-none gap-1 text-fg text-[0.75rem] leading-normal px-3 pt-1 pb-3"
    data-testid="browser-password-request"
    role="group" :aria-labelledby="`${inputId}-label`" :aria-busy="!!action"
    @keydown.exact="handleKeydown"
  >
    <label :id="`${inputId}-label`" :for="inputId" class="min-w-0 font-600">
      <span class="sr-only">{{ t('desktop.context.browserPasswordRequired') }} · </span>
      {{ t('desktop.context.browserPasswordFor') }}
      <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ request.origin }}</bdi>
    </label>
    <span :id="`${inputId}-hint`" class="text-muted">
      {{ t('desktop.context.browserPasswordHint') }}
      <span v-if="certificate" class="font-600 text-warning">{{ t('desktop.context.browserPasswordCertificate') }} <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ certificate.error }} · SHA-256 {{ certificate.fingerprint }}</bdi></span>
      <span v-else-if="request.origin.startsWith('http:')" class="font-600 text-warning">{{ t('desktop.context.browserPasswordHttp') }}</span>
    </span>
    <NScrollbar v-if="accounts.length" style="max-height: 8rem" content-class="grid gap-1">
      <span>{{ t('desktop.browser.pwSelect') }} · {{ t('desktop.browser.pwFillOnly') }}</span>
      <div class="flex flex-wrap gap-1">
        <NButton v-for="item in accounts" :key="item.id" :disabled="!!action" size="small" data-testid="browser-password-use" @click="submitSaved({ choice: 'use', sessionId, requestId: request.id, id: item.id })">
          <bdi class="max-w-[12rem] truncate">{{ item.username }}</bdi>
        </NButton>
      </div>
    </NScrollbar>
    <NCheckbox v-if="canSave" v-model:checked="save" :disabled="!!action" size="small">
      {{ t(existing ? 'desktop.browser.pwUpdate' : 'desktop.browser.pwSave') }}
    </NCheckbox>
    <template v-if="canSave && save">
      <div class="flex flex-wrap gap-2">
        <NInput v-model:value="username" class="min-w-0 flex-[1_1_8rem]" size="small" :disabled="!!action" :maxlength="320" :placeholder="t('desktop.browser.pwUser')" :input-props="{ ...passwordInputProps, 'aria-label': t('desktop.browser.pwUser') }" />
        <NInput v-model:value="passphrase" type="password" class="min-w-0 flex-[1_1_10rem]" size="small" :disabled="!!action" :maxlength="256" :placeholder="t(settings?.configured ? 'desktop.browser.pwLock' : 'desktop.browser.pwCreateLock')" :input-props="{ ...passwordInputProps, 'aria-label': t('desktop.browser.pwLock') }" />
        <NInput v-if="!settings?.configured" v-model:value="confirm" type="password" class="min-w-0 flex-[1_1_9rem]" size="small" :maxlength="256" :disabled="!!action" :placeholder="t('desktop.browser.pwConfirm')" :input-props="{ ...passwordInputProps, 'aria-label': t('desktop.browser.pwConfirm') }" />
      </div>
      <span v-if="!settings?.configured" class="text-muted">{{ t(confirm && passphrase !== confirm ? 'desktop.browser.pwMismatch' : 'desktop.browser.pwLockHint') }}</span>
      <span>{{ t('desktop.browser.pwSecret') }}</span>
    </template>
    <div class="flex min-w-0 flex-wrap items-center gap-2 mt-1">
      <NInput
        ref="input" type="password" show-password-on="click" size="small" class="min-w-0 flex-[1_1_9rem]" placeholder=""
        :input-props="inputProps" :disabled="!!action"
        @update:value="hasPassword = !!$event"
      />
      <div class="ml-auto flex flex-wrap justify-end gap-2">
        <ContentWindowTooltip placement="top">
          <template #trigger>
            <NButton size="small" data-testid="browser-password-cancel" :disabled="!!action" :loading="action === 'cancel'" @click="respond('cancel')">
              {{ t('common.cancel') }}
            </NButton>
          </template>
          <span role="tooltip">{{ t('desktop.context.browserPasswordCancelHint') }}</span>
        </ContentWindowTooltip>
        <ContentWindowTooltip placement="top">
          <template #trigger>
            <NButton size="small" type="primary" data-testid="browser-password-submit" :disabled="!!action || !ready" :loading="action === 'submit'" @click="respond('submit')">
              {{ t(save ? (existing ? 'desktop.browser.pwUpdateFill' : 'desktop.browser.pwSaveFill') : 'desktop.context.browserPasswordSubmit') }}
            </NButton>
          </template>
          <span role="tooltip">{{ t('desktop.context.browserPasswordSubmitHint') }}</span>
        </ContentWindowTooltip>
      </div>
    </div>
  </div>
</template>
