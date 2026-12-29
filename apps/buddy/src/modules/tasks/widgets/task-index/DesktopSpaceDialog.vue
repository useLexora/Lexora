<script setup lang="ts">
import type { LinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { SelectOption } from 'naive-ui'
import type { LinuxTarget } from '../space/spaceLocationHints'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskSpaceInput } from '@/modules/tasks/state/task-index/typing'
import { linuxParentPath, linuxWorkspaceOf, parseWslNetworkPath, sameLinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import { ArrowLeft16Regular, ChevronRight16Regular, Desktop16Regular, Dismiss16Regular, WindowConsole20Regular } from '@vicons/fluent'
import { NAlert, NButton, NInput, NSelect } from 'naive-ui'
import { computed, h, nextTick, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'
import DesktopSegmentedControl from '@/shared/ui/segmented-control/DesktopSegmentedControl.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import DesktopSpaceAppearancePicker from '../space/DesktopSpaceAppearancePicker.vue'
import { linuxTarget } from '../space/spaceLocationHints'
import DesktopLinuxSpaceDirectoryPicker from './DesktopLinuxSpaceDirectoryPicker.vue'
import DesktopSpaceAdvancedFields from './DesktopSpaceAdvancedFields.vue'
import DesktopSpacePrimaryDirectoryField from './DesktopSpacePrimaryDirectoryField.vue'
import { lastWslLocation, rememberSpaceLocation, useLinuxSpaceLocations } from './useLinuxSpaceLocations'
import { useSpaceEditor } from './useSpaceEditor'

type SpaceEnvironment = 'local' | LinuxTarget['kind']

const props = defineProps<{
  language: BuddyLocale
  space: LocalSpace | null
  selectDirectory: () => Promise<string | null>
  save: (input: TaskSpaceInput) => Promise<boolean>
  show: boolean
  initialTarget?: LinuxTarget
}>()
const emit = defineEmits<{ 'update:show': [show: boolean] }>()
const { t } = useBuddyI18n(() => props.language)
const { wslSupported, targetId, target, targets, issue, loading, load, reset } = useLinuxSpaceLocations()
const environment = shallowRef<SpaceEnvironment>('local')
const remote = computed(() => environment.value === 'local' ? undefined : environment.value)
const environments = computed(() => [
  { value: 'local', label: t('desktop.wsl.local') },
  ...wslSupported ? [{ value: 'wsl' as const, label: 'WSL' }] : [],
  { value: 'ssh', label: 'SSH' },
] as const)
const environmentIcons = { local: Desktop16Regular, wsl: WindowConsole20Regular, ssh: SshHostIcon }
const expected = shallowRef<LinuxWorkspace>()
const rememberedPath = shallowRef('')
const localDirectoryError = shallowRef('')
const picker = shallowRef<{ purpose: 'primary' | 'additional', path: string, selection?: string, fromFile?: boolean }>()
const advanced = shallowRef(false)
const appearanceOpen = shallowRef(false)
const dialog = useTemplateRef<HTMLElement>('dialog')
const back = useTemplateRef<InstanceType<typeof NButton>>('back')
const anchorTop = shallowRef<number>()
const advancedId = useId()
const nameId = useId()
const titleId = useId()
const targetLabelId = useId()
const targetMenuId = useId()
const targetOpen = shallowRef(false)
let returnFocus: HTMLElement | null = null
let session = 0

const { addDirectory, canSave, directoryChangeBlocked, directoryEditingDisabled, failed, form, save: confirm, saving, selectingDirectory, selectPrimaryDirectory, setPrimaryDirectory, selectAdditionalDirectory, removeAdditionalDirectory } = useSpaceEditor({
  show: () => props.show,
  space: () => props.space,
  selectDirectory: selectLocalDirectory,
  save: async (input) => {
    const workspace = linuxWorkspaceOf(input)
    if (props.space && !sameLinuxWorkspace(workspace, linuxWorkspaceOf(props.space)))
      return false
    if (workspace) {
      const roots = [...input.additionalDirectoryChanges?.add ?? []]
      if (input.primaryDirectory && !input.primaryDirectory.id)
        roots.push(input.primaryDirectory.root)
      if (roots.length) {
        const version = session
        const { ssh, wsl } = requireDesktopApi().app
        const approved = 'alias' in workspace
          ? await ssh.confirmFolders({ workspace, roots })
          : await wsl.confirmFolders({ workspace, roots })
        if (!approved || version !== session || !props.show)
          return false
      }
    }
    return props.save(input)
  },
  onSaved: () => {
    if (wslSupported && !props.space)
      rememberSpaceLocation(form.wsl, form.primaryDirectory?.root)
    emit('update:show', false)
  },
})
const boundWorkspace = computed(() => linuxWorkspaceOf(form))
const existingTarget = computed(() => {
  const workspace = linuxWorkspaceOf(props.space)
  return workspace && linuxTarget(workspace)
})
const directoryDisabled = computed(() => saving.value || selectingDirectory.value || directoryEditingDisabled.value || (!!remote.value && (loading.value || !!issue.value || !target.value)))
const submitEnabled = computed(() => canSave.value && (!remote.value || Boolean(boundWorkspace.value && form.primaryDirectory && !loading.value && !issue.value)))
const excluded = computed(() => picker.value?.purpose === 'additional'
  ? [...form.additionalDirectories.map(item => item.root), ...form.primaryDirectory ? [form.primaryDirectory.root] : []]
  : [])
const targetOptions = computed(() => (existingTarget.value ? [existingTarget.value] : targets.value).map(item => ({ label: item.name, value: item.id })))
const selectedId = computed(() => existingTarget.value?.id ?? (targetId.value || null))
const emptyList = computed(() => issue.value === 'desktop.wsl.empty' || issue.value === 'desktop.ssh.noEnabledHosts')
const title = computed(() => t(picker.value ? 'desktop.wsl.selectLinuxDirectory' : props.space ? 'desktop.tasks.editSpaceTitle' : 'desktop.tasks.createSpaceTitle'))

function targetLabel(option: SelectOption) {
  return h('span', { class: 'inline-flex min-w-0 items-center gap-2' }, [
    h(DesktopIcon, { component: environmentIcons[environment.value], size: 15, class: 'shrink-0 text-muted' }),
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
  form.ssh = undefined
  localDirectoryError.value = ''
  setPrimaryDirectory(null)
  form.additionalDirectories = []
  expected.value = undefined
  rememberedPath.value = ''
}
async function chooseEnvironment(value: SpaceEnvironment) {
  if (props.space || environment.value === value || saving.value || selectingDirectory.value)
    return
  session++
  clearBinding()
  reset()
  environment.value = value
  if (value === 'local')
    return
  const previous = value === 'wsl' ? lastWslLocation() : null
  expected.value = previous?.workspace
  rememberedPath.value = previous?.directory ?? ''
  await load(value, expected.value)
}
function chooseTarget(id: string) {
  if (props.space || saving.value || loading.value || (targetId.value === id && !issue.value))
    return
  clearBinding()
  issue.value = undefined
  targetId.value = id
}
async function selectLocalDirectory(purpose: 'primary' | 'additional') {
  const version = session
  localDirectoryError.value = ''
  const path = await props.selectDirectory()
  if (!path || session !== version)
    return null
  const unc = wslSupported && parseWslNetworkPath(path)
  if (!unc)
    return path
  if (props.space || purpose === 'additional') {
    localDirectoryError.value = t('desktop.wsl.localOnly')
    return null
  }
  await load('wsl', undefined, unc.name)
  if (version === session) {
    if (target.value)
      openPicker('primary', unc.path)
    else if (issue.value)
      localDirectoryError.value = t(issue.value)
  }
  return null
}
function openPicker(purpose: 'primary' | 'additional', path?: string, fromFile = false) {
  returnFocus = dialog.value?.ownerDocument.activeElement as HTMLElement | null
  const root = form.primaryDirectory?.root
  picker.value = { purpose, fromFile, path: path ?? (root ? linuxParentPath(root) : rememberedPath.value), selection: !path && purpose === 'primary' ? root : undefined }
  void nextTick(() => back.value?.$el.focus({ preventScroll: true }))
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
function useDirectory(workspace: LinuxWorkspace, path: string) {
  if (!picker.value || directoryDisabled.value)
    return
  const location = linuxTarget(workspace)
  const changed = !sameLinuxWorkspace(boundWorkspace.value, workspace)
  if (props.space && changed)
    return
  if (picker.value.purpose === 'additional') {
    if (boundWorkspace.value && changed)
      return
    addDirectory(path)
  }
  else {
    if (changed)
      form.additionalDirectories = []
    environment.value = location.kind
    setPrimaryDirectory(path, location.name)
  }
  targetId.value = location.id
  expected.value = workspace
  form.wsl = 'distributionId' in workspace ? workspace : undefined
  form.ssh = 'alias' in workspace ? workspace : undefined
  rememberedPath.value = linuxParentPath(path)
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
watch([() => props.show, () => props.space?.id, () => props.initialTarget], ([show]) => {
  session++
  reset()
  picker.value = undefined
  returnFocus = null
  advanced.value = false
  anchorTop.value = undefined
  appearanceOpen.value = false
  targetOpen.value = false
  localDirectoryError.value = ''
  const initial = !props.space ? props.initialTarget : undefined
  const previous = show && wslSupported && !props.space && (!initial || initial.kind === 'wsl') ? lastWslLocation() : null
  const matchingPrevious = previous && (!initial || previous.workspace.distributionId === initial.id) ? previous : null
  expected.value = linuxWorkspaceOf(props.space) ?? matchingPrevious?.workspace
  rememberedPath.value = matchingPrevious?.directory ?? ''
  environment.value = initial ? initial.kind : expected.value ? linuxTarget(expected.value).kind : 'local'
  if (show && remote.value)
    void load(remote.value, expected.value, undefined, initial)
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
        <NButton v-if="picker" ref="back" class="buddy-icon-button" quaternary size="small" :aria-label="t('desktop.wsl.backToForm')" @click="closePicker">
          <DesktopIcon :component="ArrowLeft16Regular" :size="18" />
        </NButton>
        <h2 :id="titleId" class="m-0 flex-1 text-[19px] font-650 leading-[1.5] text-strong">
          {{ title }}
        </h2>
        <NButton class="buddy-icon-button" quaternary size="small" :aria-label="t('common.close')" @click="close">
          <DesktopIcon :component="Dismiss16Regular" :size="18" />
        </NButton>
      </header>
      <form v-show="!picker" class="flex min-h-0 flex-col" @submit.prevent="submit">
        <div class="desktop-space-dialog__body grid min-h-0 gap-4 overflow-y-auto overscroll-contain">
          <div v-if="!space" class="grid gap-[6px]">
            <span class="desktop-space-dialog__label">{{ t('desktop.tasks.spaceEnvironment') }}</span>
            <DesktopSegmentedControl :model-value="environment" :options="environments" :aria-label="t('desktop.tasks.spaceEnvironment')" class="!w-full" :disabled="saving || selectingDirectory" @update:model-value="chooseEnvironment">
              <template #option="{ option }">
                <span class="inline-flex items-center gap-1.5">
                  <DesktopIcon :component="environmentIcons[option.value]" :size="16" />{{ option.label }}
                  <DesktopExperimentalTag v-if="option.value !== 'local'" :language="language" aria-hidden="true" />
                </span>
              </template>
            </DesktopSegmentedControl>
          </div>
          <div v-if="remote" class="grid gap-[6px]">
            <div class="flex items-baseline justify-between gap-2">
              <span :id="targetLabelId" class="desktop-space-dialog__label">{{ t(remote === 'ssh' ? 'desktop.ssh.host' : 'desktop.wsl.distribution') }}</span>
              <span v-if="boundWorkspace || (remote === 'wsl' && target)" class="truncate text-xs text-muted">{{ boundWorkspace?.user ?? t('desktop.wsl.defaultUser') }}</span>
            </div>
            <NSelect
              v-model:show="targetOpen" :class="remote === 'ssh' ? 'desktop-space-dialog__ssh' : 'desktop-space-dialog__distro'"
              role="combobox" aria-haspopup="listbox" :aria-expanded="targetOpen" :aria-controls="targetOpen ? targetMenuId : undefined"
              :show-arrow="!space" :value="selectedId" :options="targetOptions" :render-label="targetLabel" :placeholder="t(remote === 'ssh' ? 'desktop.ssh.selectHost' : 'desktop.wsl.distro')" :loading="loading"
              :aria-labelledby="targetLabelId" :to="dialog?.closest('dialog') ?? 'body'"
              :menu-props="{ 'id': targetMenuId, 'role': 'listbox', 'aria-labelledby': targetLabelId }" :node-props="option => ({ 'role': 'option', 'aria-selected': option.value === selectedId })"
              :disabled="!!space || saving || loading || !targetOptions.length" @update:value="chooseTarget"
            />
            <div v-if="issue" class="flex flex-wrap items-baseline gap-x-2 text-xs">
              <span :class="emptyList ? 'text-muted' : 'text-danger'" :role="emptyList ? 'status' : 'alert'">{{ t(issue) }}</span>
              <NButton v-if="issue === 'desktop.wsl.empty'" tag="a" role="link" text type="primary" size="tiny" href="https://learn.microsoft.com/windows/wsl/install" target="_blank" rel="noreferrer">
                {{ t('desktop.wsl.installGuide') }}
              </NButton>
              <NButton text type="primary" size="tiny" @click="load(remote, expected, undefined, initialTarget?.kind === remote ? initialTarget : undefined)">
                {{ t('desktop.wsl.refresh') }}
              </NButton>
            </div>
          </div>
          <DesktopSpacePrimaryDirectoryField
            :language="language" :path="form.primaryDirectory?.root" :remote="remote" :disabled="directoryDisabled"
            :show-trust="!!form.primaryDirectory && space?.primaryDirectory?.root !== form.primaryDirectory.root" @select-primary="selectDirectory('primary')" @select-package="openPicker('primary', undefined, true)" @remove-primary="setPrimaryDirectory(null)"
          />
          <div class="grid gap-[6px]">
            <label :for="nameId" class="desktop-space-dialog__label">{{ t('desktop.tasks.spaceName') }}</label>
            <div class="flex min-w-0 items-center gap-2">
              <DesktopSpaceAppearancePicker v-model:show="appearanceOpen" v-model:icon="form.icon" v-model:icon-color="form.iconColor" :disabled="saving" :language="language" />
              <NInput v-model:value="form.name" :input-props="{ 'id': nameId, 'aria-required': true }" :disabled="saving" maxlength="80" :placeholder="t(remote ? 'desktop.wsl.automaticName' : 'desktop.tasks.spaceNamePlaceholder')" />
            </div>
          </div>
          <div>
            <NButton quaternary size="small" class="-ml-1" :aria-controls="advancedId" :aria-expanded="advanced" @click="toggleAdvanced">
              <template #icon>
                <DesktopIcon :component="ChevronRight16Regular" :class="{ 'rotate-90': advanced }" :size="14" />
              </template>
              {{ t('desktop.tasks.spaceAdvanced') }}
            </NButton>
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
      <DesktopLinuxSpaceDirectoryPicker
        v-if="picker && target" :language="language" :targets="targets" :target="target" :expected="boundWorkspace ?? expected" :initial-path="picker.path" :initial-selection="picker.selection" :from-file="picker.fromFile"
        :allow-target-change="!space && picker.purpose === 'primary'" :excluded="excluded" :disabled="directoryDisabled" @cancel="closePicker" @choose="useDirectory"
      />
    </div>
  </ContentWindowModal>
</template>

<style scoped lang="scss">
:global(.n-card.desktop-space-frame) {
  width: min(540px, calc(100vw - 24px));
  margin-block-start: var(--space-anchor, auto);
  border-radius: 10px;
  background: transparent;
  box-shadow: none;

}

:global(.n-card.desktop-space-frame.is-picking) {
  width: min(584px, calc(100vw - 24px));
}

:global(.n-modal-container:has(.desktop-space-frame) > .n-modal-mask) {
  background: rgb(26 31 35 / 30%);
}

:global([data-buddy-theme='dark'] .n-modal-container:has(.desktop-space-frame) > .n-modal-mask) {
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

  :deep(:is(button, a):focus-visible) {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }

  :deep(.n-form-item-label),
  :deep(.desktop-space-dialog__label) {
    color: var(--buddy-text-strong);
    font-size: 13px;
    font-weight: 600;
  }

  :deep(.desktop-space-dialog__body) {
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

  :deep(.desktop-space-dialog__footer) {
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
