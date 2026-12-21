<script setup lang="ts">
import type { GitProgram, GitProgramAction } from '@buddy-shared/spaces/repository'
import { NButton } from 'naive-ui'
import { computed, onMounted, shallowRef } from 'vue'
import { useSettingsContext } from '../../settingsContext'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const { gitProgram, applicationSettings } = useSettingsContext()
const zh = computed(() => applicationSettings.language.value === 'zh-CN')
const program = shallowRef<GitProgram | null>(null)
const configured = shallowRef(applicationSettings.config.value?.desktop.gitExecutable)
const pending = shallowRef<GitProgramAction>()
const error = shallowRef('')
const label = computed(() => {
  if (program.value)
    return `Git ${program.value.version}`
  if (pending.value === 'detect')
    return zh.value ? '正在检测…' : 'Detecting…'
  if (configured.value)
    return zh.value ? '指定的 Git 程序不可用' : 'Configured Git executable unavailable'
  return zh.value ? '未检测到 Git' : 'Git not found'
})

async function run(action: GitProgramAction) {
  if (pending.value)
    return
  pending.value = action
  error.value = ''
  try {
    const result = await gitProgram(action)
    if (result === 'invalid') {
      error.value = zh.value ? '请选择有效的 Git 可执行文件。原设置已保留。' : 'Choose a valid Git executable. Your previous setting was kept.'
    }
    else if (result) {
      program.value = result.program
      configured.value = result.configured
    }
  }
  catch {
    error.value = zh.value ? '无法检查或保存 Git 程序，请重试。' : 'Could not check or save the Git executable. Try again.'
  }
  finally {
    pending.value = undefined
  }
}
onMounted(() => run('detect'))
</script>

<template>
  <DesktopSettingRow :label="label" :error="error || null">
    <template #labelExtra>
      <span v-if="program" class="text-[12px] text-muted">{{ configured ? (zh ? '指定路径' : 'Custom path') : (zh ? '自动检测' : 'Automatic') }}</span>
    </template>
    <template #hint>
      <code v-if="configured || program" class="break-all text-[12px] text-muted">{{ configured || program?.path }}</code>
    </template>
    <div class="flex flex-wrap justify-end items-center gap-3">
      <NButton v-if="configured" text size="small" :disabled="!!pending" @click="run('reset')">
        {{ zh ? '恢复自动检测' : 'Use automatic detection' }}
      </NButton>
      <NButton v-else text size="small" :disabled="!!pending" @click="run('detect')">
        {{ zh ? '重新检测' : 'Detect again' }}
      </NButton>
      <NButton size="small" :disabled="!!pending" @click="run('select')">
        {{ zh ? '选择文件' : 'Choose file' }}
      </NButton>
    </div>
  </DesktopSettingRow>
</template>
