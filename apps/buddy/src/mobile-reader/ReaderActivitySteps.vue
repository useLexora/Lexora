<script setup lang="ts">
import type { ReaderSend, ReaderWireEntry } from './readerProtocol'
import { computed, provide, watch } from 'vue'
import { BuddyChatImageToolDetails, useChatTranscriptValue } from '../modules/tasks/reader'
import ReaderActivityStepHeading from './ReaderActivityStepHeading.vue'
import ReaderLiveStepDetail from './ReaderLiveStepDetail.vue'
import ReaderProgress from './ReaderProgress.vue'
import { useReaderStrings } from './readerStrings'
import { readerToolImageHostKey } from './readerToolImages'
import ReaderToolImages from './ReaderToolImages.vue'

type StepPage = NonNullable<ReaderWireEntry['steps']>
const props = defineProps<{ runId: string, groupId: string, language: string, steps?: StepPage, send: ReaderSend }>()
provide(readerToolImageHostKey, { runId: computed(() => props.runId), send: action => props.send(action) })
const labels = useReaderStrings()
const expanded = useChatTranscriptValue('activity:expanded-steps', new Set<string>())
function load(cursor?: string | null) {
  if (!props.steps?.loading)
    props.send({ action: 'activity-steps', runId: props.runId, groupId: props.groupId, ...(cursor ? { cursor } : {}) })
}
watch(() => props.steps, (steps, previous) => {
  if (!steps) {
    load()
  }
  else if (previous && expanded.value.size) {
    const waiting = new Set(previous.items.filter(step => !step.messageId).map(step => step.id))
    for (const step of steps.items) {
      if (step.messageId && waiting.has(step.id) && expanded.value.has(step.id) && !step.detail)
        props.send({ action: 'detail', id: step.messageId })
    }
  }
}, { immediate: true })
function toggle(step: StepPage['items'][number]) {
  const next = new Set(expanded.value)
  if (!next.delete(step.id)) {
    next.add(step.id)
    if (step.messageId && !step.detail)
      props.send({ action: 'detail', id: step.messageId })
  }
  expanded.value = next
}
</script>

<template>
  <div class="activity-steps">
    <article v-for="step in steps?.items" :key="step.id" :data-step-id="step.id">
      <ReaderActivityStepHeading :step="step" :language="language" :open="expanded.has(step.id)" @toggle="toggle(step)" />
      <ReaderLiveStepDetail v-if="!step.messageId && expanded.has(step.id)" :run-id="runId" :group-id="groupId" :step-id="step.id" :send="send" />
      <BuddyChatImageToolDetails
        v-if="expanded.has(step.id) && step.detail?.image"
        :language="language === 'en' ? 'en-US' : 'zh-CN'" :presentation="step.detail.image" :tool-call-id="step.id" :renderer="ReaderToolImages"
      />
      <div v-else-if="step.messageId && expanded.has(step.id)" class="tool-call-detail">
        <pre v-if="step.detail?.text" class="tool-output">{{ step.detail.text }}</pre>
        <ReaderProgress v-if="!step.detail || step.detail.loading" :label="labels.loadingOutput" />
        <p v-else-if="step.detail?.error" class="message-error">
          {{ step.detail.error }}
        </p>
        <p v-else-if="step.detail?.text === '' && !step.detail.resourceId" class="message-meta">
          {{ labels.noOutput }}
        </p>
        <p v-if="step.detail?.notice" class="message-meta">
          {{ step.detail.notice }}
        </p>
        <button v-if="step.detail?.error && !step.detail.loading" type="button" class="tool-detail-action" @click="send({ action: 'detail', id: step.messageId })">
          {{ labels.retry }}
        </button>
        <button v-if="step.detail?.resourceId" type="button" class="tool-detail-action" @click="send({ action: 'resource', id: step.messageId, resourceId: step.detail.resourceId })">
          {{ labels.openFull }}
        </button>
      </div>
    </article>
    <ReaderProgress v-if="!steps || steps.loading" :label="labels.loadingSteps" />
    <button v-if="steps?.stale && !steps.loading" class="transcript-retry" type="button" @click="load()">
      {{ labels.refreshSteps }}
    </button>
    <button v-else-if="steps && !steps.loading && (steps.failed || steps.nextCursor)" :class="steps.failed ? 'transcript-retry' : 'activity-load-more'" type="button" @click="load(steps.nextCursor)">
      {{ steps.failed ? labels.retrySteps : labels.moreSteps }}
    </button>
  </div>
</template>

<style scoped>
.activity-load-more {
  min-height: 44px;
  padding: 4px;
  font-size: .8em;
  color: var(--reader-muted);
  opacity: .92;
}
</style>
