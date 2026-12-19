<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NInput, useMessage } from 'naive-ui'
import { onBeforeUnmount, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'

const props = defineProps<{
  api: Pick<DesktopBrowserApi, 'respondToPassword'>
  sessionId: string
  request: NonNullable<DesktopBrowserState['passwordRequest']>
  language: BuddyLocale
}>()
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

function clearInput() {
  if (input.value?.inputElRef)
    input.value.inputElRef.value = ''
  input.value?.clear()
}
onBeforeUnmount(clearInput)

async function respond(choice: 'submit' | 'cancel') {
  const field = input.value?.inputElRef
  if (!field || action.value || (choice === 'submit' && !field.value))
    return
  action.value = choice
  const password = choice === 'submit' ? field.value : null
  clearInput()
  try {
    const accepted = await props.api.respondToPassword(props.sessionId, props.request.id, password)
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
      <span v-if="request.origin.startsWith('http:')" class="font-600 text-warning">{{ t('desktop.context.browserPasswordHttp') }}</span>
    </span>
    <div class="flex min-w-0 flex-wrap items-center gap-2 mt-1">
      <NInput
        ref="input" type="password" size="small" class="min-w-0 flex-[1_1_9rem]" placeholder=""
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
            <NButton size="small" type="primary" data-testid="browser-password-submit" :disabled="!!action || !hasPassword" :loading="action === 'submit'" @click="respond('submit')">
              {{ t('desktop.context.browserPasswordSubmit') }}
            </NButton>
          </template>
          <span role="tooltip">{{ t('desktop.context.browserPasswordSubmitHint') }}</span>
        </ContentWindowTooltip>
      </div>
    </div>
  </div>
</template>
