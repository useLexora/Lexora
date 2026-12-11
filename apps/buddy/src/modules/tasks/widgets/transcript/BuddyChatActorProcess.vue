<script setup lang="ts">
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { ActorProcessPresentation } from './taskTranscriptProjection'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronDown16Regular, ChevronRight16Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, inject, onScopeDispose, shallowRef } from 'vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useExecutionTree } from '../../state/runs/chatExecutionContext'
import { useExecutionDetail } from '../../state/runs/useExecutionDetail'
import BuddyExecutionProcess from '../executions/BuddyExecutionProcess.vue'
import { executionLabels } from '../executions/executionLabels'
import BuddyChatTokenUsage from './BuddyChatTokenUsage.vue'
import BuddyChatTurnChanges from './BuddyChatTurnChanges.vue'
import BuddyChatTurnOutputs from './BuddyChatTurnOutputs.vue'
import { mountedTranscriptResourcesKey, projectedTranscriptKey } from './taskTranscriptProjection'

const props = defineProps<{ runId: string, language: BuddyLocale }>()
const emit = defineEmits<{ openArtifact: [artifact: LocalArtifact], openChanges: [id: string] }>()
const projection = inject(projectedTranscriptKey, null)
const cached = computed(() => projection?.processes?.get(props.runId))
const localExpanded = shallowRef(false)
const tree = useExecutionTree()
const target = computed(() => {
  const record = tree?.groups.value.byRun.get(props.runId)
  return record && tree ? tree.target(record) : null
})
const expanded = computed({
  get: () => projection ? !!cached.value : target.value && tree ? tree.isProcessExpanded(target.value) : localExpanded.value,
  set: (value: boolean) => {
    if (target.value && tree)
      tree.setProcessExpanded(target.value, value)
    else
      localExpanded.value = value
  },
})
const live = projection ? null : useExecutionDetail(target, expanded)
const state = computed<ActorProcessPresentation | null>(() => cached.value ?? (live
  ? {
      rows: live.rows.value,
      detail: live.detail.value,
      loading: live.loading.value,
      failed: live.failed.value,
      incompleteHistory: live.incompleteHistory.value,
    }
  : null))
const resources = inject(mountedTranscriptResourcesKey, null)
if (resources) {
  const read = () => expanded.value && state.value ? [props.runId, state.value] as const : null
  resources.processes.add(read)
  onScopeDispose(() => resources.processes.delete(read))
}
const labels = computed(() => executionLabels(props.language))
</script>

<template>
  <div class="grid min-w-0 gap-2" data-testid="actor-process" :data-execution-id="runId">
    <NButton quaternary size="tiny" class="justify-self-start text-muted" :aria-expanded="expanded" @click="expanded = !expanded">
      <template #icon>
        <DesktopIcon :component="expanded ? ChevronDown16Regular : ChevronRight16Regular" :size="16" />
      </template>
      {{ labels.process }}
    </NButton>
    <div v-if="expanded && state" class="grid min-w-0 gap-3 border-l-1 border-l-solid border-l-border pl-3">
      <NSpin v-if="state.loading" :size="16" />
      <p v-if="state.failed" role="alert" class="m-0 text-danger text-[12px]">
        {{ labels.loadFailed }} <NButton text @click="live?.refresh()">
          {{ labels.reload }}
        </NButton>
      </p>
      <BuddyExecutionProcess :rows="state.rows" :language="language" />
      <BuddyChatTokenUsage v-if="state.detail?.usage" :usage="state.detail.usage" :language="language" />
      <template v-if="state.detail">
        <BuddyChatTurnOutputs v-if="state.detail.artifacts.length" :artifacts="state.detail.artifacts" :language="language" @open-artifact="emit('openArtifact', $event)" />
        <BuddyChatTurnChanges v-if="state.detail.changes" :change-set="state.detail.changes" :language="language" @open-changes="emit('openChanges', $event)" />
      </template>
      <p v-if="state.incompleteHistory" role="alert" class="text-warning text-[12px]">
        {{ labels.incompleteHistory }}
      </p>
    </div>
  </div>
</template>
