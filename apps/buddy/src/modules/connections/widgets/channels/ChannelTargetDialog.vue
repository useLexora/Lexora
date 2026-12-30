<script setup lang="ts">
import type { MessageChannelApi, MessageChannelTarget } from '@buddy-shared/messageChannels/messageChannelApi'
import type { ChannelBinding } from '../../model/channelBindings'
import { telegramChatIdSchema } from '@buddy-shared/messageChannels/messageChannelApi'
import { NAlert, NInput } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import ChannelBindings from './ChannelBindings.vue'
import ChannelDialog from './ChannelDialog.vue'

const props = defineProps<{
  api: MessageChannelApi
  connectionId: string
  target?: MessageChannelTarget
  bindings: ChannelBinding[]
}>()
const emit = defineEmits<{ close: [], saved: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const id = useId()
const name = shallowRef(props.target?.name ?? '')
const chatId = shallowRef('')
const valid = computed(() => telegramChatIdSchema.safeParse(chatId.value).success)
const saving = shallowRef(false)
const failed = shallowRef(false)
onScopeDispose(requireDesktopApi().app.onHidden(() => {
  chatId.value = ''
  emit('close')
}))
onScopeDispose(() => {
  chatId.value = ''
})

async function save() {
  if (!name.value.trim() || !valid.value || saving.value)
    return
  saving.value = true
  failed.value = false
  try {
    await props.api.saveTarget({ connectionId: props.connectionId, targetId: props.target?.targetId, name: name.value.trim(), chatId: chatId.value.trim() })
    emit('saved')
  }
  catch {
    failed.value = true
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <ChannelDialog
    :title="t(target ? 'channels.replaceTarget' : 'channels.addTarget')" :submit-label="t(target ? 'channels.rebind' : 'common.save')"
    :busy="saving" :disabled="!name.trim() || !valid" @close="emit('close')" @submit="save"
  >
    <template v-if="target">
      <NAlert type="warning" :show-icon="false">
        {{ t('channels.targetImpact', { name: target.name }) }}
      </NAlert>
      <ChannelBindings :bindings="bindings" />
    </template>
    <div class="grid gap-1.5">
      <label :for="`${id}-name`">{{ t('channels.targetName') }}</label>
      <NInput v-model:value="name" :disabled="saving" :maxlength="128" :input-props="{ id: `${id}-name` }" />
    </div>
    <div class="grid gap-1.5">
      <label :for="`${id}-chat`">{{ t('channels.chatId') }}</label>
      <NInput v-model:value="chatId" :input-props="{ 'id': `${id}-chat`, 'autocomplete': 'off', 'aria-describedby': `${id}-hint` }" :status="chatId && !valid ? 'error' : undefined" :disabled="saving" />
      <p :id="`${id}-hint`" role="status" class="m-0 text-muted text-[13px]">
        {{ t(chatId && !valid ? 'channels.invalidChatId' : 'channels.chatHint') }}
      </p>
    </div>
    <NAlert v-if="failed" type="error" role="alert" :show-icon="false">
      {{ t('channels.targetFailed') }}
    </NAlert>
  </ChannelDialog>
</template>
