<script setup lang="ts">
import type { RepositoryDiff } from '@buddy-shared/spaces/repository'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { FileComparison } from '../../model/context-panel/taskContextPanel'
import type { WorkspaceFilesApi } from './useWorkspaceFilePreview'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { monacoFileLanguage } from '@/shared/ui/monaco/monacoFileLanguage'
import DesktopMonacoDiff from './DesktopMonacoDiff.vue'

const props = defineProps<{
  comparison: FileComparison
  target: SpaceFileTarget
  files: WorkspaceFilesApi
  language: BuddyLocale
  sideBySide: boolean
  wrap: boolean
}>()
const { t } = useBuddyI18n(() => props.language)
const result = shallowRef<RepositoryDiff | 'unavailable'>()
const status = computed(() => {
  switch (result.value) {
    case 'clean': return t('desktop.files.clean')
    case 'conflict': return t('desktop.files.conflict')
    case 'identical': return t('desktop.files.identical')
    case 'large': return t('desktop.context.changePreview.oversized')
    case 'binary': return t('desktop.context.changePreview.binary')
    case 'unavailable': return t('desktop.context.changePreview.unavailable')
    default: return t('desktop.context.editorLoading')
  }
})
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
async function refresh() {
  clearTimeout(timer)
  const request = ++generation
  const { path, group } = props.comparison
  const value = await props.files.repositoryDiff({ ...props.target, path, group }).catch(() => 'unavailable' as const)
  if (generation === request)
    result.value = value
}
watch(() => props.comparison, refresh, { immediate: true })
const stop = props.files.onFilesChanged((event) => {
  if (event.directoryId === props.target.directoryId && event.directoryRevision === props.target.revision) {
    clearTimeout(timer)
    timer = setTimeout(refresh, 300)
  }
})
onScopeDispose(() => {
  generation++
  clearTimeout(timer)
  stop()
})
defineExpose({ refresh })
</script>

<template>
  <div class="repository-diff flex-1 min-w-0 min-h-0" :data-comparison="comparison.group">
    <DesktopMonacoDiff v-if="typeof result === 'object'" show-whitespace-changes :path="comparison.path" :language="monacoFileLanguage(comparison.path)" :before="result.before" :after="result.after" :wrap="wrap" :side-by-side="sideBySide">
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
  </div>
</template>
