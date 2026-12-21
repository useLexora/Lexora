<script setup lang="ts">
import type { ActionResult, ImagePreviewRequest, ImagePreviewResponse, ImagePreviewSnapshot, PerformAction } from './imagePreviewChannel'
import { darkTheme, NConfigProvider } from 'naive-ui'
import { onScopeDispose, shallowRef } from 'vue'
import BuddyImageViewer from './BuddyImageViewer.vue'
import { imagePreviewChannel } from './imagePreviewChannel'

const props = defineProps<{ session: string }>()
const channel = imagePreviewChannel(props.session)
const state = shallowRef<ImagePreviewSnapshot>()
const pending = new Map<number, (result: ActionResult) => void>()
let nextId = 0

function send(request: ImagePreviewRequest) {
  channel.postMessage(request)
}

const requestAction: PerformAction = (action, src) => {
  const id = ++nextId
  return new Promise<ActionResult>((resolve) => {
    pending.set(id, resolve)
    send({ type: 'action', action, src, id })
  })
}

channel.onmessage = ({ data }: MessageEvent<ImagePreviewResponse>) => {
  if (data.type === 'result') {
    pending.get(data.id)?.(data.result)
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
    resolve('cancelled')
  pending.clear()
})
</script>

<template>
  <NConfigProvider v-if="state" :theme="state.dark ? darkTheme : null" :theme-overrides="state.themeOverrides">
    <BuddyImageViewer
      :view="state" :perform="requestAction"
      @retry="send({ type: 'retry', id: state.id })"
      @select="index => send({ type: 'select', index })"
      @close="send({ type: 'close' })"
    />
  </NConfigProvider>
</template>
