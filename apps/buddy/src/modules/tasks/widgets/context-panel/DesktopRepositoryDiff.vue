<script setup lang="ts">
import type { RepositoryDiff } from '@buddy-shared/spaces/repository'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { FileComparison } from '../../model/context-panel/taskContextPanel'
import type { WorkspaceFilesApi } from './useWorkspaceFilePreview'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { onScopeDispose, shallowRef, watch } from 'vue'
import DesktopTextComparison from '@/shared/ui/monaco/DesktopTextComparison.vue'

const props = defineProps<{
  comparison: FileComparison
  target: SpaceFileTarget
  files: WorkspaceFilesApi
  language: BuddyLocale
  sideBySide: boolean
  wrap: boolean
}>()
const result = shallowRef<RepositoryDiff | 'unavailable'>()
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
async function refresh() {
  clearTimeout(timer)
  const request = ++generation
  const { path } = props.comparison
  const source = props.comparison.group === 'extension'
    ? props.comparison.read()
    : props.files.repositoryDiff({ ...props.target, path, group: props.comparison.group })
  const value = await source.catch(() => 'unavailable' as const)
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
    <DesktopTextComparison :result="result" :path="comparison.path" :language="language" :wrap="wrap" :side-by-side="sideBySide" />
  </div>
</template>
