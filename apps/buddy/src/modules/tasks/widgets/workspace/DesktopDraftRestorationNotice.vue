<script setup lang="ts">
import type { TaskDraftRestoration } from '../../contracts'
import type { DraftRestorationChoice } from '../../state/drafts/typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopChatComposerFrame } from '@/modules/prompt-input/ui'
import DesktopDraftConflictDialog from './DesktopDraftConflictDialog.vue'

const props = defineProps<{
  language: BuddyLocale
  restoration: TaskDraftRestoration
}>()
const emit = defineEmits<{ resolved: [] }>()
const { t } = useBuddyI18n(() => props.language)
const state = computed(() => props.restoration.state.value)
const conflict = computed(() => props.restoration.conflict.value)
const loading = computed(() => !props.restoration.freshDraft?.value && (state.value === 'pending' || state.value === 'restoring'))
const showConflict = shallowRef(false)

async function choose(key: string, choice: DraftRestorationChoice) {
  const resolved = await props.restoration.resolveConflict(key, choice)
  if (resolved) {
    showConflict.value = false
    emit('resolved')
  }
  return resolved
}

watch(() => conflict.value?.targetKey, () => {
  showConflict.value = false
})
</script>

<template>
  <DesktopChatComposerFrame
    v-if="loading || state === 'failed' || state === 'conflict'"
    class="desktop-draft-restoration pb-6" single-line-toolbar :aria-busy="loading"
  >
    <template #editor>
      <p v-if="state === 'failed' || state === 'conflict'" class="m-0 py-1 text-warning" role="alert">
        {{ t(`desktop.chat.draftRestoration.${state}`) }}
      </p>
    </template>
    <template #leading>
      <NButton v-if="state === 'failed'" size="small" @click="restoration.restore()">
        {{ t('desktop.chat.draftRestoration.retry') }}
      </NButton>
      <NButton v-else-if="state === 'conflict'" size="small" @click="showConflict = true">
        {{ t('desktop.chat.draftRestoration.review') }}
      </NButton>
    </template>
  </DesktopChatComposerFrame>

  <DesktopDraftConflictDialog
    v-if="showConflict && conflict" :conflict="conflict" :language="language" :resolve-conflict="choose"
    @close="showConflict = false"
  />
</template>
