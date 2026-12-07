<script setup lang="ts">
import type { ImagePreviewAction, ImagePreviewRequest, ImagePreviewResponse, ImagePreviewSnapshot } from './imagePreviewChannel'
import { darkTheme, NConfigProvider } from 'naive-ui'
import { onScopeDispose, shallowRef } from 'vue'
import BuddyImageViewer from './BuddyImageViewer.vue'
import { imagePreviewChannel } from './imagePreviewChannel'

const props = defineProps<{ session: string }>()
const channel = imagePreviewChannel(props.session)
const state = shallowRef<ImagePreviewSnapshot>()
const pending = new Map<number, (ok: boolean) => void>()
let nextId = 0

function send(request: ImagePreviewRequest) {
  channel.postMessage(request)
}

function requestAction(action: ImagePreviewAction, index: number) {
  const src = state.value?.sources[index]
  if (!src)
    return Promise.resolve(false)
  const id = ++nextId
  return new Promise<boolean>((resolve) => {
    pending.set(id, resolve)
    send({ type: 'action', action, index, src, id })
  })
}

async function copySource() {
  if (!await requestAction('copy', state.value!.current))
    throw new Error('Image copy failed')
}

channel.onmessage = ({ data }: MessageEvent<ImagePreviewResponse>) => {
  if (data.type === 'result') {
    pending.get(data.id)?.(data.ok)
    pending.delete(data.id)
  }
  else if (data.type === 'state') {
    const root = document.documentElement
    for (const name of Object.keys(state.value?.variables ?? {})) {
      if (!(name in data.state.variables))
        root.style.removeProperty(name)
    }
    for (const [name, value] of Object.entries(data.state.variables))
      root.style.setProperty(name, value)
    root.dataset.buddyTheme = data.state.dark ? 'dark' : 'light'
    root.lang = data.state.language
    state.value = data.state
  }
}
send({ type: 'ready' })
onScopeDispose(() => {
  channel.close()
  for (const resolve of pending.values())
    resolve(false)
  pending.clear()
})
</script>

<template>
  <NConfigProvider v-if="state" :theme="state.dark ? darkTheme : null" :theme-overrides="state.themeOverrides">
    <BuddyImageViewer
      :current="state.current" :sources="state.sources" :names="state.names" :language="state.language"
      :click-to-inspect="state.clickToInspect" :referenced="state.referenced" :copy-source="copySource"
      :reference-image="state.canReference ? index => requestAction('reference', index) : undefined"
      @update:current="index => send({ type: 'select', index })"
      @close="send({ type: 'close' })"
    />
  </NConfigProvider>
</template>
