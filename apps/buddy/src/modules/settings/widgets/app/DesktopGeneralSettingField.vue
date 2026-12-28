<script setup lang="ts">
import type { LexoraConfigPatch } from '@buddy-electron/shared/desktopApi'
import type { GeneralSettingField } from '../../model/settingsRegistry'
import { NSelect, NSpin, NSwitch, useMessage } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useSettingsContext } from '../../settingsContext'
import { useSettingMutation } from '../../state/useSettingMutation'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const props = defineProps<{ field: GeneralSettingField }>()
const { applicationSettings: { config, language, updateSettings } } = useSettingsContext()
const { languageOptions, t } = useBuddyI18n(language)
const message = useMessage()
const { pending: pendingFields, save: saveSetting } = useSettingMutation<GeneralSettingField>(updateSettings, () => message.error(t('desktop.settings.saveFailed')))
const pending = computed(() => pendingFields.value.has(props.field))
const contextPanelModes = computed(() => [
  { label: t('desktop.settings.contextPanelTask'), value: 'task' },
  { label: t('desktop.settings.contextPanelSpace'), value: 'space' },
  { label: t('desktop.settings.contextPanelIndependent'), value: 'independent' },
])
const exitBehaviors = computed(() => [
  { label: t('desktop.settings.exitKeepService'), value: 'keep_service' },
  { label: t('desktop.settings.exitStopService'), value: 'stop_service' },
])
const labels = computed(() => ({
  exitBehavior: { title: t('desktop.settings.exitBehavior'), description: t('desktop.settings.exitBehaviorDescription'), testId: 'exit-behavior-setting' },
  language: { title: t('settings.language'), description: '', testId: undefined },
  contextPanelMode: { title: t('desktop.settings.contextPanelMode'), description: t('desktop.settings.contextPanelModeDescription'), testId: 'context-panel-mode-setting' },
  contextPanelGlobal: { title: t('desktop.settings.contextPanelGlobal'), description: t('desktop.settings.contextPanelGlobalDescription'), testId: 'context-panel-global-setting' },
  contextPanelAutoCollapse: { title: t('desktop.settings.contextPanelAutoCollapse'), description: t('desktop.settings.contextPanelAutoCollapseDescription'), testId: 'context-panel-auto-collapse-setting' },
  pasteTextAsAttachment: { title: t('desktop.settings.pasteTextAsAttachment'), description: t('desktop.settings.pasteTextAsAttachmentDescription'), testId: 'paste-text-as-attachment-setting' },
  chineseInputTriggers: { title: t('desktop.settings.chineseInputTriggers'), description: t('desktop.settings.chineseInputTriggersDescription'), testId: 'chinese-input-triggers-setting' },
  taskAutoSortByActivity: { title: t('desktop.settings.taskAutoSortByActivity'), description: t('desktop.settings.taskAutoSortByActivityDescription'), testId: 'task-auto-sort-setting' },
}))
const taskAutoSortRules = computed(() => [
  t('desktop.settings.taskAutoSortByActivityRuleAuto'),
  t('desktop.settings.taskAutoSortByActivityRuleManual'),
  t('desktop.settings.taskAutoSortByActivityRuleSwitch'),
  t('desktop.settings.taskAutoSortByActivityRuleDrag'),
  t('desktop.settings.taskAutoSortByActivityRuleScope'),
])
const isToggle = computed(() => props.field !== 'language' && props.field !== 'contextPanelMode')
function save(patch: LexoraConfigPatch) {
  return saveSetting(props.field, patch)
}
</script>

<template>
  <DesktopSettingRow v-if="config" :label="labels[field].title" :description="labels[field].description" :toggle="isToggle" :data-testid="labels[field].testId">
    <template #default="{ controlAttrs }">
      <NSelect v-if="field === 'language'" v-bind="controlAttrs" :options="languageOptions" :value="config.desktop.language" :disabled="pending" @update:value="save({ desktop: { language: $event } })" />
      <NSelect v-else-if="field === 'exitBehavior'" v-bind="controlAttrs" :options="exitBehaviors" :value="config.desktop.exitBehavior" :disabled="pending" @update:value="save({ desktop: { exitBehavior: $event } })" />
      <NSelect v-else-if="field === 'contextPanelMode'" v-bind="controlAttrs" :options="contextPanelModes" :value="config.desktop.contextPanelMode" :disabled="pending" @update:value="save({ desktop: { contextPanelMode: $event } })" />
      <NSwitch v-else-if="field === 'contextPanelGlobal'" v-bind="controlAttrs" :aria-disabled="pending" :round="false" :value="config.desktop.contextPanelGlobal" :loading="pending" :disabled="pending" @update:value="save({ desktop: { contextPanelGlobal: $event } })" />
      <NSwitch v-else-if="field === 'contextPanelAutoCollapse'" v-bind="controlAttrs" :aria-disabled="pending" :round="false" :value="config.desktop.contextPanelAutoCollapse" :loading="pending" :disabled="pending" @update:value="save({ desktop: { contextPanelAutoCollapse: $event } })" />
      <NSwitch v-else-if="field === 'pasteTextAsAttachment'" v-bind="controlAttrs" :round="false" :value="config.desktop.chat.pasteTextAsAttachment" :loading="pending" :disabled="pending" :aria-disabled="pending" @update:value="save({ desktop: { chat: { pasteTextAsAttachment: $event } } })" />
      <NSwitch v-else-if="field === 'chineseInputTriggers'" v-bind="controlAttrs" :round="false" :value="config.desktop.chat.chineseInputTriggers" :loading="pending" :disabled="pending" :aria-disabled="pending" @update:value="save({ desktop: { chat: { chineseInputTriggers: $event } } })" />
      <NSwitch v-else-if="field === 'taskAutoSortByActivity'" v-bind="controlAttrs" :round="false" :value="config.desktop.taskSidebar.autoSortByActivity" :loading="pending" :disabled="pending" :aria-disabled="pending" @update:value="save({ desktop: { taskSidebar: { autoSortByActivity: $event } } })" />
      <NSpin v-if="pending && !isToggle" size="small" />
    </template>
    <template #hint>
      <details v-if="field === 'taskAutoSortByActivity'" class="desktop-settings-row__rules" data-testid="task-auto-sort-rules">
        <summary class="cursor-pointer select-none text-[0.7rem] text-muted hover:text-fg">
          {{ t('desktop.settings.taskAutoSortByActivityRules') }}
        </summary>
        <ul class="m-0 mt-[0.35rem] grid list-disc gap-[0.25rem] pl-[1.05rem] text-[0.7rem] leading-[1.5] text-muted">
          <li v-for="rule in taskAutoSortRules" :key="rule">
            {{ rule }}
          </li>
        </ul>
      </details>
    </template>
  </DesktopSettingRow>
</template>
