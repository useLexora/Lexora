<script setup lang="ts">
import type { ReaderMessage } from './readerProtocol'
import { Image20Regular } from '@vicons/fluent'
import { useIntersectionObserver } from '@vueuse/core'
import { computed, inject, shallowRef, useTemplateRef, watch } from 'vue'
import { readerTurnWindowKey } from './readerLoadingPolicy'
import { useReaderStrings } from './readerStrings'

type Resource = ReaderMessage['resources'][number]
const props = defineProps<{ resource: Resource, photo: NonNullable<Resource['photo']> }>()
const emit = defineEmits<{ load: [revision: string, retry: boolean], open: [revision: string, options?: true] }>()
const labels = useReaderStrings()
const turnWindow = inject(readerTurnWindowKey, undefined)
const slot = useTemplateRef('slot')
const near = shallowRef(false)
const brokenSource = shallowRef<string>()
const loadedSource = shallowRef<string>()
const showReference = computed(() => {
  const { status, thumbnail } = props.photo
  if (status === 'unavailable')
    return true
  return turnWindow?.value && (status === 'failed' || (status === 'ready' && (!thumbnail || thumbnail === brokenSource.value)))
})
const src = computed(() => near.value && props.photo.status === 'ready' ? props.photo.thumbnail : undefined)
const failed = computed(() => props.photo.status === 'failed' || (!!src.value && src.value === brokenSource.value))
useIntersectionObserver(slot, ([entry]) => near.value = !!entry?.isIntersecting, {
  root: computed(() => slot.value?.closest('.reader-viewport')),
  rootMargin: '160px 0px',
})
watch([near, () => props.photo.status], ([visible, status]) => {
  if (visible && status === 'idle')
    emit('load', props.photo.revision, false)
})
watch(src, () => {
  brokenSource.value = undefined
  loadedSource.value = undefined
})
function retry() {
  if (!near.value)
    return
  if (props.photo.status === 'failed')
    emit('load', props.photo.revision, true)
  else
    brokenSource.value = undefined
}
</script>

<template>
  <div ref="slot" class="message-photo" @contextmenu.prevent.stop="resource.available && emit('open', photo.revision, true)">
    <button
      v-if="showReference" type="button" class="photo-reference" :disabled="!resource.available"
      :aria-label="[labels.openImage, resource.name, resource.description].filter(Boolean).join(' · ')" @click="emit('open', photo.revision)"
    >
      <Image20Regular class="reader-icon" aria-hidden="true" />
      <span>{{ resource.available ? labels.loadImage : labels.unavailableImage }}</span>
    </button>
    <button
      v-else class="photo-preview" :disabled="!resource.available"
      :aria-label="[labels.openImage, resource.name, resource.description].filter(Boolean).join(' · ')" @click="emit('open', photo.revision)"
    >
      <img v-if="src && !failed" :key="src" :src="src" alt="" @load="loadedSource = ($event.currentTarget as HTMLImageElement).src" @error="brokenSource = ($event.currentTarget as HTMLImageElement).src">
    </button>
    <div v-if="!showReference && (!src || loadedSource !== src || failed)" class="photo-placeholder">
      <span v-if="failed" role="status">{{ labels.unavailableImage }}</span>
      <span v-else-if="near" class="photo-spinner" role="status" :aria-label="labels.loadingImage" />
      <button v-if="failed" class="photo-retry" @click="retry">
        {{ labels.retry }}
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.message-photo {
  position: relative;
  background: var(--reader-brush);
}
.photo-reference {
  display: flex;
  flex-direction: column;
  gap: 5px;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 2px;
  font-size: clamp(12px, .8em, 15px);
  line-height: 1.25;
  color: var(--reader-muted);
}
.photo-reference .reader-icon {
  width: 27px;
  height: 27px;
}
.photo-preview,
.photo-preview img {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  object-fit: cover;
}
.photo-placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: var(--reader-muted);
  font-size: clamp(12px, .8em, 14px);
  line-height: 1.25;
  text-align: center;
}
.photo-spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--reader-border);
  border-top-color: var(--reader-accent);
  border-radius: 50%;
  animation: photo-spin .75s linear infinite;
}
@keyframes photo-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .photo-spinner { animation: none; }
}
.photo-retry {
  min-width: 48px;
  min-height: 44px;
  pointer-events: auto;
  color: var(--reader-accent);
}
</style>
