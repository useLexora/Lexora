<script setup lang="ts">
import type { ExtensionSettingValue } from '@buddy-shared/extensions/extensionSettings'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'

const props = defineProps<{
  value: string
  detectedPath?: string | null
  disabled: boolean
  language: BuddyLocale
  controlAttrs: { 'aria-labelledby': string, 'aria-describedby': string | undefined }
  pick: () => Promise<string | null>
  redetect?: () => void
  save: (value: ExtensionSettingValue) => Promise<'saved' | 'failed' | 'stale'>
}>()
const picking = shallowRef(false)
const error = shallowRef(false)
const restoreLabel = computed(() => props.language === 'zh-CN' ? '恢复自动检测' : 'Use automatic detection')
let disposed = false
onScopeDispose(() => disposed = true)

function restoreOrDetect() {
  error.value = false
  if (props.value)
    void props.save('')
  else props.redetect?.()
}

async function choose() {
  if (props.disabled || picking.value)
    return
  picking.value = true
  error.value = false
  try {
    const value = await props.pick()
    if (!disposed && value !== null)
      await props.save(value)
  }
  catch { error.value = true }
  finally { picking.value = false }
}
</script>

<template>
  <div v-bind="controlAttrs" role="group" class="grid min-w-0 gap-2">
    <output v-if="!redetect && (value || detectedPath !== undefined)" class="block min-w-0">
      <code v-if="value || detectedPath" class="block text-[12px] break-all">{{ value || detectedPath }}</code>
      <span v-else class="text-[12px] text-muted">{{ language === 'zh-CN' ? '未找到路径' : 'No path found' }}</span>
    </output>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1" :class="{ 'program-actions': redetect }">
      <span v-if="!redetect" class="text-[12px] text-muted">{{ value ? (language === 'zh-CN' ? '指定路径' : 'Custom path') : (language === 'zh-CN' ? '自动检测' : 'Automatic') }}</span>
      <NButton v-else text size="small" :disabled="disabled || picking" @click="restoreOrDetect">
        {{ value ? restoreLabel : (language === 'zh-CN' ? '重新检测' : 'Detect again') }}
      </NButton>
      <NButton :size="redetect ? 'small' : 'tiny'" :disabled="disabled || picking" :loading="picking" @click="choose">
        {{ language === 'zh-CN' ? '选择文件' : 'Choose file' }}
      </NButton>
      <NButton v-if="value && !redetect" text size="tiny" :disabled="disabled || picking" @click="restoreOrDetect">
        {{ restoreLabel }}
      </NButton>
    </div>
    <small v-if="error" class="text-danger text-[12px]" role="alert">{{ language === 'zh-CN' ? '无法选择文件，请重试。原有配置未改变。' : 'Could not choose a file. Retry; the saved configuration is unchanged.' }}</small>
  </div>
</template>

<style scoped lang="scss">
.program-actions {
  @container (min-width: 561px) {
    justify-content: end;
  }
}
</style>
