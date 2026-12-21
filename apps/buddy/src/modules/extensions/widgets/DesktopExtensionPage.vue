<script setup lang="ts">
import type { ExtensionViewInput } from '@buddy-shared/extensions/extensionApi'
import { NButton, NEmpty } from 'naive-ui'
import { computed } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter } from 'vue-router'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useExtensionContext } from '../extensionContext'
import { extensionNavigationTitle } from '../extensionDisplay'
import DesktopExtensionSurface from './DesktopExtensionSurface.vue'

const props = defineProps<{ extensionId: string }>()
const router = useRouter()
const { state, views, language } = useExtensionContext()
const viewId = crypto.randomUUID()
onBeforeRouteLeave(() => views.prepareClose(viewId))
onBeforeRouteUpdate((to, from) => to.params.extensionId === from.params.extensionId || views.prepareClose(viewId))
const plugin = computed(() => state.installed.value.find(item => item.manifest.id === props.extensionId && item.enabled && item.compatible))
const input = computed<ExtensionViewInput | null>(() => {
  const navigation = plugin.value?.manifest.contributes.navigation
  return navigation ? { viewId, extensionId: props.extensionId, viewType: navigation.view, resource: null, state: {}, stateVersion: 0 } : null
})
</script>

<template>
  <section class="extension-page flex flex-col w-full h-full min-h-0" :data-extension-page="extensionId">
    <header v-if="plugin?.manifest.contributes.navigation?.showHeader !== false" class="flex items-center flex-none py-0 px-[20px] border-b-1 border-b-solid border-b-border text-[14px] text-strong min-h-region-header">
      <strong>{{ views.surfaces.get(viewId)?.documentInfo?.title ?? (plugin ? extensionNavigationTitle(plugin.manifest, language) : (language === 'en-US' ? 'Plugin' : '插件')) }}</strong>
    </header>
    <DesktopExtensionSurface v-if="input" :input="input" visible />
    <NEmpty v-else class="extension-page__empty" :description="language === 'en-US' ? 'This plugin is unavailable' : '此插件暂时不可用'">
      <template #extra>
        <NButton @click="router.push(desktopRouteLocations.extensions())">
          {{ language === 'en-US' ? 'Manage plugins' : '管理插件' }}
        </NButton>
      </template>
    </NEmpty>
  </section>
</template>

<style scoped lang="scss">
.extension-page__empty { margin: auto; }
</style>
