<script setup lang="ts">
import type { ExtensionProgramDetection } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionSettingValue } from '@buddy-shared/extensions/extensionSettings'
import type { PluginSettingField } from '../../model/settingsRegistry'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useChatModelCatalog } from '@/modules/models'
import { pluginSettingDisplay } from '../../model/settingsRegistry'
import { useSettingsContext } from '../../settingsContext'
import DesktopPluginExecutableSetting from './DesktopPluginExecutableSetting.vue'
import DesktopPluginSettingField from './DesktopPluginSettingField.vue'

const props = defineProps<{ field: PluginSettingField, compact?: boolean }>()
const { pluginSettings, applicationSettings } = useSettingsContext()
const { models, providers } = useChatModelCatalog()
const { conditions, configurations, invalidKeys, pending } = pluginSettings
const { t, locale } = useBuddyI18n(applicationSettings.language)
const displayItem = computed(() => pluginSettingDisplay(props.field, locale.value))
const savedValue = computed(() => configurations.value[props.field.extensionId]?.[props.field.item.key])
const program = computed(() => {
  const { extensionId, item } = props.field
  const name = item.type === 'string' && item.program
  if (!name)
    return
  return {
    name: name === 'git' ? 'Git' : name,
    detect: () => pluginSettings.detectProgramExecutable(extensionId, name),
    pick: () => pluginSettings.selectProgramExecutable(extensionId, name),
  }
})
const detection = shallowRef<ExtensionProgramDetection | null | 'checking' | 'failed'>()
const refresh = shallowRef(0)
watch([program, () => program.value && savedValue.value, refresh], async ([source, value], _previous, cleanup) => {
  if (!source || typeof value !== 'string') {
    detection.value = undefined
    return
  }
  let current = true
  cleanup(() => current = false)
  detection.value = 'checking'
  const result = await source.detect().catch(() => 'failed' as const)
  if (current)
    detection.value = result
}, { immediate: true })
const programStatus = computed(() => {
  const result = detection.value
  if (!program.value || result === undefined)
    return
  const zh = locale.value === 'zh-CN'
  const path = typeof savedValue.value === 'string' ? savedValue.value : ''
  const name = program.value.name
  if (result === 'checking')
    return { title: zh ? '正在检测本机程序…' : 'Checking local installation…', path }
  if (result === 'failed')
    return { title: zh ? '本机检测失败，请重试' : 'Local check failed. Try again.', path }
  if (!result) {
    const title = path
      ? (zh ? `指定的本机 ${name} 不可用` : `Configured local ${name} unavailable`)
      : (zh ? `未在本机找到 ${name}` : `${name} not found locally`)
    return { title, path }
  }
  const origin = path ? (zh ? '本机指定路径' : 'Local · Custom') : (zh ? '本机自动检测' : 'Local · Automatic')
  return {
    title: result.version ? `${name} ${result.version}` : displayItem.value.title,
    path: path || result.path,
    origin: result.version ? origin : `${origin} · ${zh ? '仅检查路径' : 'Path only'}`,
  }
})
const error = shallowRef<string | null>(null)
watch(() => props.field, (field, _old, cleanup) => cleanup(conditions.observe(field)), { immediate: true })
const condition = computed(() => props.field.item.enabledWhen ? conditions.states.value[conditions.key(props.field)] : { status: 'ready' as const, value: true })
const invalid = computed(() => invalidKeys.value[props.field.extensionId]?.includes(props.field.item.key) ?? false)
const saving = computed(() => pending.value.has(props.field.extensionId) || !configurations.value[props.field.extensionId])
const reason = computed(() => condition.value?.reason ?? (condition.value?.status === 'unavailable' ? (applicationSettings.language.value === 'zh-CN' ? '暂时无法判断此项是否可用，请重试。' : 'Availability could not be determined. Please retry.') : undefined))
async function save(value: ExtensionSettingValue) {
  error.value = null
  const unchanged = value === savedValue.value
  const result = await pluginSettings.save(props.field, value)
  if (result === 'saved' && program.value && unchanged)
    refresh.value++
  if (result === 'failed')
    error.value = t('desktop.settings.saveFailed')
  return result
}
</script>

<template>
  <DesktopPluginSettingField
    :item="displayItem"
    :compact="compact"
    :error="error"
    :value="savedValue === undefined ? field.item.default : savedValue"
    :program-status="programStatus"
    :disabled="saving || (!invalid && condition?.value !== true)"
    :repair-disabled="saving"
    :saving="pending.has(field.extensionId)"
    :condition-reason="reason"
    :condition-unavailable="condition?.status === 'unavailable'"
    :invalid="invalid"
    :models="models"
    :providers="providers"
    :language="applicationSettings.language.value"
    @change="save"
    @draft="conditions.draft(field, $event)"
    @retry="conditions.refresh(field.extensionId)"
  >
    <template v-if="program" #control="{ value, disabled, controlAttrs }">
      <DesktopPluginExecutableSetting
        :key="field.revision"
        :value="typeof value === 'string' ? value : ''"
        :disabled="disabled || detection === 'checking'"
        :language="applicationSettings.language.value"
        :control-attrs="controlAttrs"
        :pick="program.pick"
        :redetect="() => refresh++"
        :save="save"
      />
    </template>
    <template v-else-if="$slots.control" #control="control">
      <slot name="control" v-bind="control" :save="save" />
    </template>
  </DesktopPluginSettingField>
</template>
