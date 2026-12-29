<script setup lang="ts">
import type { TextComparison } from '@buddy-shared/extensions/extensionWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopMonacoDiff from './DesktopMonacoDiff.vue'
import { monacoFileLanguage } from './monacoFileLanguage'

const props = defineProps<{
  result?: TextComparison
  path: string
  language: BuddyLocale
  sideBySide: boolean
  wrap?: boolean
}>()
const { t } = useBuddyI18n(() => props.language)
const status = computed(() => {
  switch (props.result) {
    case 'clean': return t('desktop.files.clean')
    case 'conflict': return t('desktop.files.conflict')
    case 'identical': return t('desktop.files.identical')
    case 'large': return t('desktop.context.changePreview.oversized')
    case 'binary': return t('desktop.context.changePreview.binary')
    case 'unavailable': return t('desktop.context.changePreview.unavailable')
    default: return t('desktop.context.editorLoading')
  }
})
</script>

<template>
  <DesktopMonacoDiff v-if="typeof result === 'object'" show-whitespace-changes :path="path" :language="monacoFileLanguage(path)" :before="result.before" :after="result.after" :wrap="wrap" :side-by-side="sideBySide">
    <template #loading>
      {{ t('desktop.context.editorLoading') }}
    </template>
    <template #error>
      {{ t('desktop.context.editorLoadFailed') }}
    </template>
  </DesktopMonacoDiff>
  <div v-else class="grid place-content-center h-full text-muted text-[12px] px-3 text-center">
    {{ status }}
  </div>
</template>
