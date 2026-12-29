<script setup lang="ts">
import type { SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NCheckbox, NScrollbar } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{
  accounts: SavedAccount[]
  allowReuse?: boolean
  submit?: boolean
  busy: boolean
  language: BuddyLocale
}>()
const emit = defineEmits<{ select: [id: string, reuse: boolean] }>()
const { t } = useBuddyI18n(() => props.language)
const fillLabel = computed(() => t(props.submit ? 'desktop.context.browserAuthSubmit' : 'desktop.context.browserPasswordSubmit'))
const reuse = shallowRef(false)
</script>

<template>
  <NScrollbar style="max-height: 8rem" content-class="grid gap-1.5">
    <div v-for="item in accounts" :key="item.id" class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
      <bdi class="text-[13px] font-500 [overflow-wrap:anywhere]">{{ item.username }}</bdi>
      <NButton
        size="small" type="primary" :disabled="busy" :aria-label="`${fillLabel} · ${item.username}`"
        data-testid="browser-password-use" @click="emit('select', item.id, !!allowReuse && reuse)"
      >
        {{ fillLabel }}
      </NButton>
    </div>
  </NScrollbar>
  <NCheckbox v-if="allowReuse" v-model:checked="reuse" :disabled="busy" size="small" data-testid="browser-password-reuse">
    {{ t(submit ? 'desktop.context.browserAuthReuseSubmit' : 'desktop.context.browserAuthReuse') }}
  </NCheckbox>
  <span v-if="allowReuse && reuse" class="text-muted">{{ t('desktop.context.browserAuthReuseHint') }}</span>
</template>
