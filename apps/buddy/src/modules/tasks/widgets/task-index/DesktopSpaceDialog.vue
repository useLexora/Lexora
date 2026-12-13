<script setup lang="ts">
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { WslWorkspace } from '@buddy-shared/spaces/wslWorkspace'
import type { SelectOption } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskSpaceInput } from '@/modules/tasks/state/task-index/typing'
import { parseWslNetworkPath, sameWslWorkspace, wslParentPath } from '@buddy-shared/spaces/wslWorkspace'
import { ArrowLeft16Regular, ChevronRight16Regular, Desktop16Regular, Dismiss16Regular, WindowConsole20Regular } from '@vicons/fluent'
import { NAlert, NButton, NInput, NSelect } from 'naive-ui'
import { computed, h, nextTick, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopSegmentedControl from '@/shared/ui/segmented-control/DesktopSegmentedControl.vue'
import DesktopSpaceAppearancePicker from '../space/DesktopSpaceAppearancePicker.vue'
import DesktopSpaceAdvancedFields from './DesktopSpaceAdvancedFields.vue'
import DesktopSpacePrimaryDirectoryField from './DesktopSpacePrimaryDirectoryField.vue'
import DesktopWslSpaceDirectoryPicker from './DesktopWslSpaceDirectoryPicker.vue'
import { useSpaceEditor } from './useSpaceEditor'
import { lastWslLocation, rememberSpaceLocation, useWslSpaceLocations } from './useWslSpaceBrowser'

const props = defineProps<{
  language: BuddyLocale
  space: LocalSpace | null
  selectDirectory: () => Promise<string | null>
  save: (input: TaskSpaceInput) => Promise<boolean>
  show: boolean
}>()
const emit = defineEmits<{ 'update:show': [show: boolean] }>()
const { t } = useBuddyI18n(() => props.language)
const { supported, distribution, distributions, issue, loading, load, reset } = useWslSpaceLocations()
const environment = shallowRef<'local' | 'wsl'>('local')
const remote = computed(() => environment.value === 'wsl')
const environments = computed(() => [{ value: 'local', label: t('desktop.wsl.local') }, { value: 'wsl', label: 'WSL' }] as const)
const expected = shallowRef<WslWorkspace>()
const rememberedPath = shallowRef('')
const localDirectoryError = shallowRef('')
const picker = shallowRef<{ purpose: 'primary' | 'additional', path: string, selection?: string }>()
const advanced = shallowRef(false)
const appearanceOpen = shallowRef(false)
const dialog = useTemplateRef<HTMLElement>('dialog')
const back = useTemplateRef<HTMLButtonElement>('back')
const anchorTop = shallowRef<number>()
const advancedId = useId()
const nameId = useId()
const titleId = useId()
const distroLabelId = useId()
const distroMenuId = useId()
const distroOpen = shallowRef(false)
let returnFocus: HTMLElement | null = null
let session = 0

const { addDirectory, canSave, directoryChangeBlocked, directoryEditingDisabled, failed, form, save: confirm, saving, selectingDirectory, selectPrimaryDirectory, setPrimaryDirectory, selectAdditionalDirectory, removeAdditionalDirectory } = useSpaceEditor({
  show: () => props.show,
  space: () => props.space,
  selectDirectory: selectLocalDirectory,
  save: async (input) => {
    if (input.wsl) {
      const roots = [...input.additionalDirectoryChanges?.add ?? []]
      if (input.primaryDirectory && !input.primaryDirectory.id)
        roots.push(input.primaryDirectory.root)
      if (roots.length && !await window.lexoraDesktop!.app.wsl.confirmFolders({ workspace: { ...input.wsl }, roots }))
        return false
    }
    return props.save(input)
  },
  onSaved: () => {
    if (supported && !props.space)
      rememberSpaceLocation(form.wsl, form.primaryDirectory?.root)
    emit('update:show', false)
  },
})
const directoryDisabled = computed(() => saving.value || selectingDirectory.value || directoryEditingDisabled.value || (remote.value && (loading.value || !!issue.value || !distribution.value)))
const submitEnabled = computed(() => canSave.value && (!remote.value || Boolean(form.wsl && form.primaryDirectory && !loading.value && !issue.value)))
const excluded = computed(() => picker.value?.purpose === 'additional'
  ? [...form.additionalDirectories.map(item => item.root), ...form.primaryDirectory ? [form.primaryDirectory.root] : []]
  : [])
const distroOptions = computed(() => props.space?.wsl
  ? [{ label: props.space.wsl.distributionName, value: props.space.wsl.distributionId }]
  : distributions.value.map(item => ({ label: item.name, value: item.id })))
const issueText = computed(() => issue.value === 'list'
  ? t('desktop.wsl.listFailed')
  : issue.value === 'empty' ? t('desktop.wsl.empty') : issue.value ? t(`desktop.wsl.error.${issue.value}`) : '')
const title = computed(() => t(picker.value ? 'desktop.wsl.selectLinuxDirectory' : props.space ? 'desktop.tasks.editSpaceTitle' : 'desktop.tasks.createSpaceTitle'))

function distributionLabel(option: SelectOption) {
  return h('span', { class: 'inline-flex min-w-0 items-center gap-2' }, [
    h(DesktopIcon, { component: WindowConsole20Regular, size: 15, class: 'shrink-0 text-muted' }),
    h('span', { class: 'truncate' }, String(option.label)),
  ])
}
function toggleAdvanced() {
  const frame = dialog.value?.closest<HTMLElement>('.desktop-space-frame')
  anchorTop.value = !advanced.value && frame?.offsetParent
    ? frame.getBoundingClientRect().top - frame.offsetParent.getBoundingClientRect().top
    : undefined
  advanced.value = !advanced.value
}
function clearBinding() {
  form.wsl = undefined
  localDirectoryError.value = ''
  setPrimaryDirectory(null)
  form.additionalDirectories = []
  expected.value = undefined
  rememberedPath.value = ''
}
async function chooseEnvironment(value: 'local' | 'wsl') {
  if (props.space || environment.value === value || saving.value || selectingDirectory.value)
    return
  session++
  clearBinding()
  reset()
  environment.value = value
  if (value === 'wsl') {
    const previous = lastWslLocation()
    expected.value = previous?.workspace
    rememberedPath.value = previous?.directory ?? ''
    await load(expected.value)
  }
}
function chooseDistribution(id: string) {
  if (props.space || saving.value || (distribution.value === id && !issue.value))
    return
  clearBinding()
  issue.value = null
  distribution.value = id
}
async function selectLocalDirectory(purpose: 'primary' | 'additional') {
  const version = session
  localDirectoryError.value = ''
  const path = await props.selectDirectory()
  if (!path || session !== version)
    return null
  const unc = supported && parseWslNetworkPath(path)
  if (!unc)
    return path
  if (props.space || purpose === 'additional') {
    localDirectoryError.value = t('desktop.wsl.localOnly')
    return null
  }
  await load(undefined, unc.name)
  if (version === session) {
    if (distribution.value)
      openPicker('primary', unc.path)
    else
      localDirectoryError.value = issueText.value
  }
  return null
}
function openPicker(purpose: 'primary' | 'additional', path?: string) {
  returnFocus = dialog.value?.ownerDocument.activeElement as HTMLElement | null
  const root = form.primaryDirectory?.root
  picker.value = { purpose, path: path ?? (root ? wslParentPath(root) : rememberedPath.value), selection: !path && purpose === 'primary' ? root : undefined }
  void nextTick(() => back.value?.focus({ preventScroll: true }))
}
function selectDirectory(purpose: 'primary' | 'additional') {
  if (directoryDisabled.value)
    return
  if (remote.value)
    openPicker(purpose)
  else if (purpose === 'primary')
    void selectPrimaryDirectory()
  else
    void selectAdditionalDirectory()
}
function closePicker() {
  picker.value = undefined
  const trigger = returnFocus
  returnFocus = null
  void nextTick(() => trigger?.focus({ preventScroll: true }))
}
function useDirectory(workspace: WslWorkspace, path: string) {
  if (!picker.value || directoryDisabled.value)
    return
  if (picker.value.purpose === 'additional') {
    if (form.wsl && !sameWslWorkspace(form.wsl, workspace))
      return
    addDirectory(path)
  }
  else {
    if (!remote.value || (form.wsl && !sameWslWorkspace(form.wsl, workspace)))
      form.additionalDirectories = []
    environment.value = 'wsl'
    setPrimaryDirectory(path, workspace.distributionName)
  }
  distribution.value = workspace.distributionId
  expected.value = workspace
  form.wsl = workspace
  rememberedPath.value = wslParentPath(path)
  closePicker()
}
function close() {
  if (picker.value)
    closePicker()
  else
    emit('update:show', false)
}
function submit() {
  if (submitEnabled.value && !picker.value)
    void confirm()
}
watch([() => props.show, () => props.space?.id], ([show]) => {
  session++
  reset()
  picker.value = undefined
  returnFocus = null
  advanced.value = false
  anchorTop.value = undefined
  appearanceOpen.value = false
  distroOpen.value = false
  localDirectoryError.value = ''
  const previous = show && supported && !props.space ? lastWslLocation() : null
  expected.value = props.space?.wsl ?? previous?.workspace
  rememberedPath.value = previous?.directory ?? ''
  environment.value = expected.value ? 'wsl' : 'local'
  if (show && remote.value)
    void load(expected.value)
}, { immediate: true })
</script>

<template>
  <ContentWindowModal
    preset="card" class="desktop-space-frame" :class="{ 'is-picking': picker }" :show="show" :closable="false" :bordered="false" :content-style="{ padding: 0 }" :aria-labelledby="titleId"
    :style="anchorTop === undefined || picker ? undefined : { '--space-anchor': `min(${anchorTop}px, max(12px, 100dvh - 240px))` }" :close-on-esc="!appearanceOpen && !picker"
    @esc="picker ? closePicker() : appearanceOpen = false" @update:show="!$event && close()"
  >
    <div ref="dialog" class="desktop-space-dialog">
      <header class="flex shrink-0 items-center gap-2">
        <button v-if="picker" ref="back" class="desktop-space-dialog__icon" type="button" :aria-label="t('desktop.wsl.backToForm')" @click="closePicker">
          <DesktopIcon :component="ArrowLeft16Regular" :size="18" />
        </button>
        <h2 :id="titleId" class="m-0 flex-1 text-[19px] font-650 leading-[1.5] text-strong">
          {{ title }}
        </h2>
        <button class="desktop-space-dialog__icon" type="button" :aria-label="t('common.close')" @click="close">
          <DesktopIcon :component="Dismiss16Regular" :size="18" />
        </button>
      </header>
      <form v-show="!picker" class="flex min-h-0 flex-col" @submit.prevent="submit">
        <div class="desktop-space-dialog__body grid min-h-0 gap-4 overflow-y-auto overscroll-contain">
          <div v-if="supported && !space" class="grid gap-[6px]">
            <span class="desktop-space-dialog__label">{{ t('desktop.tasks.spaceEnvironment') }}</span>
            <DesktopSegmentedControl :model-value="environment" :options="environments" :aria-label="t('desktop.tasks.spaceEnvironment')" class="!w-full" :disabled="saving || selectingDirectory" @update:model-value="chooseEnvironment">
              <template #option="{ option }">
                <span class="inline-flex items-center gap-2" :class="{ 'font-600 text-accent': environment === option.value }"><DesktopIcon :component="option.value === 'local' ? Desktop16Regular : WindowConsole20Regular" :size="16" />{{ option.label }}</span>
              </template>
            </DesktopSegmentedControl>
          </div>
          <div v-if="remote" class="grid gap-[6px]">
            <div class="flex items-baseline justify-between gap-2">
              <span :id="distroLabelId" class="desktop-space-dialog__label">{{ t('desktop.wsl.distribution') }}</span>
              <span v-if="distribution" class="truncate text-xs text-muted">{{ form.wsl?.user ?? t('desktop.wsl.defaultUser') }}</span>
            </div>
            <NSelect
              v-model:show="distroOpen" class="desktop-space-dialog__distro" role="combobox" aria-haspopup="listbox" :aria-expanded="distroOpen" :aria-controls="distroOpen ? distroMenuId : undefined" show-arrow :value="space?.wsl?.distributionId ?? (distribution || null)" :options="distroOptions" :render-label="distributionLabel" :placeholder="t('desktop.wsl.distro')" :loading="loading"
              :aria-labelledby="distroLabelId" :to="dialog?.closest('dialog') ?? 'body'"
              :menu-props="{ 'id': distroMenuId, 'role': 'listbox', 'aria-labelledby': distroLabelId }" :node-props="option => ({ 'role': 'option', 'aria-selected': option.value === (space?.wsl?.distributionId ?? distribution) })" :disabled="saving || loading || !distroOptions.length" @update:value="chooseDistribution"
            />
            <div v-if="issue" class="flex flex-wrap items-center gap-2 text-xs text-muted" role="status">
              <span>{{ issueText }}</span>
              <a v-if="issue === 'empty'" href="https://learn.microsoft.com/windows/wsl/install" target="_blank" rel="noreferrer">{{ t('desktop.wsl.installGuide') }}</a>
              <NButton text @click="load(expected)">
                {{ t('desktop.wsl.refresh') }}
              </NButton>
            </div>
          </div>
          <DesktopSpacePrimaryDirectoryField
            :language="language" :path="form.primaryDirectory?.root" :remote="remote" :disabled="directoryDisabled"
            :show-trust="!!form.primaryDirectory && space?.primaryDirectory?.root !== form.primaryDirectory.root" @select-primary="selectDirectory('primary')" @remove-primary="setPrimaryDirectory(null)"
          />
          <div class="grid gap-[6px]">
            <label :for="nameId" class="desktop-space-dialog__label">{{ t('desktop.tasks.spaceName') }}</label>
            <div class="flex min-w-0 items-center gap-2">
              <DesktopSpaceAppearancePicker v-model:show="appearanceOpen" v-model:icon="form.icon" v-model:icon-color="form.iconColor" :disabled="saving" :language="language" />
              <NInput v-model:value="form.name" :input-props="{ 'id': nameId, 'aria-required': true }" :disabled="saving" maxlength="80" :placeholder="t(remote ? 'desktop.wsl.automaticName' : 'desktop.tasks.spaceNamePlaceholder')" />
            </div>
          </div>
          <div>
            <button type="button" class="desktop-space-dialog__advanced" :aria-controls="advancedId" :aria-expanded="advanced" @click="toggleAdvanced">
              <DesktopIcon :component="ChevronRight16Regular" :class="{ 'rotate-90': advanced }" :size="14" /> {{ t('desktop.tasks.spaceAdvanced') }}
            </button>
            <div v-if="advanced" :id="advancedId" class="pt-3">
              <DesktopSpaceAdvancedFields
                v-model:memory="form.memoryScope" :language="language" :directories="form.additionalDirectories" :limit-reached="form.additionalDirectories.length + Number(Boolean(form.primaryDirectory)) >= 32"
                :saving="saving" :directory-disabled="directoryDisabled" @add="selectDirectory('additional')" @remove="removeAdditionalDirectory"
              />
            </div>
          </div>
          <NAlert v-if="directoryChangeBlocked || (space && space.activeRunCount > 0)" :show-icon="false" :type="directoryChangeBlocked ? 'warning' : 'info'">
            {{ t(directoryChangeBlocked ? 'desktop.tasks.spaceActiveRunDirectoryWarning' : 'desktop.tasks.spaceActiveRunUpdateWarning') }}
          </NAlert>
          <NAlert v-if="localDirectoryError && !remote" :show-icon="false" type="warning">
            {{ localDirectoryError }}
          </NAlert>
          <NAlert v-if="failed" :show-icon="false" type="error">
            {{ t('desktop.command.failed') }}
          </NAlert>
        </div>
        <div class="desktop-space-dialog__footer">
          <NButton @click="close">
            {{ t('common.cancel') }}
          </NButton>
          <NButton type="primary" attr-type="submit" :disabled="!submitEnabled" :loading="saving">
            {{ t(space ? 'common.save' : 'desktop.tasks.createSpaceAction') }}
          </NButton>
        </div>
      </form>
      <DesktopWslSpaceDirectoryPicker
        v-if="picker" :language="language" :distributions="distributions" :distribution="distribution" :expected="form.wsl ?? expected" :initial-path="picker.path" :initial-selection="picker.selection"
        :allow-target-change="!space && picker.purpose === 'primary'" :excluded="excluded" :disabled="directoryDisabled" @cancel="closePicker" @choose="useDirectory"
      />
    </div>
  </ContentWindowModal>
</template>

<style lang="scss">
.n-card.desktop-space-frame {
  width: min(540px, calc(100vw - 24px));
  margin-block-start: var(--space-anchor, auto);
  border-radius: 10px;
  background: transparent;
  box-shadow: none;

  &.is-picking {
    width: min(584px, calc(100vw - 24px));
  }
}

.n-modal-container:has(.desktop-space-frame) > .n-modal-mask {
  background: rgb(26 31 35 / 30%);
}

[data-buddy-theme='dark'] .n-modal-container:has(.desktop-space-frame) > .n-modal-mask {
  background: rgb(0 0 0 / 49%);
}

.desktop-space-dialog {
  --space-inset: clamp(15px, 3vw, 23px);
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - var(--space-anchor, 12px) - 12px);
  overflow: hidden;
  border: 1px solid var(--buddy-border-strong);
  border-radius: 10px;
  background: var(--buddy-surface-raised);
  color: var(--buddy-text-primary);
  box-shadow: var(--buddy-shadow-overlay);
  font-family: var(--buddy-font-ui);

  > header {
    padding: 14px var(--space-inset);
    border-bottom: 1px solid var(--buddy-border-subtle);
  }

  button:focus-visible {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }

  .n-form-item-label,
  &__label {
    color: var(--buddy-text-strong);
    font-size: 13px;
    font-weight: 600;
  }

  &__body {
    padding: 17px calc(var(--space-inset) - 6px) 13px var(--space-inset);
    scrollbar-gutter: stable;

    &::-webkit-scrollbar {
      width: 6px;
    }

    &::-webkit-scrollbar-thumb {
      border-radius: 3px;
      background: var(--buddy-border-strong);
    }
  }

  &__icon,
  &__advanced {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: 0;
    border-radius: var(--buddy-icon-button-radius);
    background: transparent;
    color: var(--buddy-text-secondary);
    cursor: pointer;

    &:hover {
      background: var(--buddy-state-hover);
      color: var(--buddy-text-strong);
    }
  }

  &__icon {
    width: 28px;
    height: 28px;
  }

  &__advanced {
    min-height: 28px;
    margin-left: -4px;
    padding: 3px 5px;
    font-size: 13px;
  }

  &__footer {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px var(--space-inset);
    border-top: 1px solid var(--buddy-border-subtle);
    background: var(--buddy-surface-raised);
  }
}
</style>
