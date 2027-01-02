<script setup lang="ts">
import type { ImageNodeProps } from 'markstream-vue'
import { readInlineArtifactImageId } from '@buddy-shared/artifacts/inlineArtifactImage'
import { useIntersectionObserver } from '@vueuse/core'
import { computed, inject, shallowRef, useTemplateRef, watch } from 'vue'
import { readerImageHostKey } from './readerInlineImages'
import { useReaderStrings } from './readerStrings'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ node: ImageNodeProps['node'] }>()
const host = inject(readerImageHostKey)!
const labels = useReaderStrings()
const container = useTemplateRef('container')
const near = shallowRef(false)
const broken = shallowRef<string[]>([])
const artifactId = computed(() => props.node.loading ? undefined : readInlineArtifactImageId(props.node.src?.trim() ?? ''))
const item = computed(() => {
  const id = artifactId.value
  return id ? host.output.value?.items.find(entry => entry.id === `artifact:${id}` && entry.image) : undefined
})
const name = computed(() => props.node.alt?.trim() || item.value?.name || labels.value.unavailableImage)
const preview = computed(() => item.value?.preview)
const src = computed(() => [preview.value?.src, item.value?.thumbnail].find(url => url && !broken.value.includes(url)))
const failed = computed(() => preview.value?.status === 'failed' || (preview.value?.src && broken.value.includes(preview.value.src)))
const unavailable = computed(() => item.value?.available === false || host.output.value?.failed)
const target = computed(() => {
  const image = item.value
  const runId = host.runId.value
  return runId && image?.available && image.revision ? { runId, resourceId: image.id, revision: image.revision } : undefined
})
useIntersectionObserver(container, ([entry]) => near.value = !!entry?.isIntersecting, {
  root: computed(() => container.value?.closest('.reader-viewport')),
  rootMargin: '160px 0px',
})
const identity = [host.runId, artifactId, () => target.value?.revision] as const
watch(identity, () => broken.value = [])
// An eviction is not a new visibility event. Only retry a dropped request after reconnect.
const waiting = computed(() => !!preview.value && preview.value.status !== 'ready')
watch([near, ...identity, waiting], () => {
  if (near.value && target.value && !preview.value)
    host.send({ action: 'artifact-preview', ...target.value })
})
function retry() {
  broken.value = []
  if (target.value)
    host.send({ action: 'artifact-preview', ...target.value, retry: true })
  else if (host.runId.value)
    host.send({ action: 'outputs', runId: host.runId.value, retry: 'true' })
}
</script>

<template>
  <span v-if="artifactId" ref="container" class="reader-inline-image">
    <button v-if="target" type="button" class="inline-open" :aria-label="`${labels.openImage} · ${name}`" @click.prevent="host.send({ action: 'artifact', ...target })">
      <img v-if="src" :src="src" :alt="name" loading="lazy" decoding="async" @error="broken = [...broken, ($event.currentTarget as HTMLImageElement).src]">
      <span v-else :aria-busy="preview?.status === 'loading'">{{ name }}</span>
    </button>
    <span v-else>{{ name }}</span>
    <span v-if="failed || (!target && unavailable)" class="inline-error" role="status">
      <span>{{ src ? `${name} · ${labels.previewFailed}` : labels.previewFailed }}</span>
      <button type="button" @click.prevent="retry">{{ labels.retry }}</button>
    </span>
  </span>
  <span v-else>{{ props.node.loading ? labels.loadingImage : name }}</span>
</template>

<style scoped lang="scss">
.reader-inline-image {
  display: block;
  margin-block: .5em;
  color: var(--reader-muted);
  overflow-wrap: anywhere;
}
.inline-open {
  display: block;
  width: 100%;
  padding: 0;
  text-align: start;
  color: var(--reader-accent);
}
.inline-open img {
  display: block;
  width: 100%;
  height: auto;
}
.inline-error {
  display: flex;
  align-items: center;
  gap: .5em;
  font-size: .9em;
}
.inline-error button {
  flex: none;
}
</style>
