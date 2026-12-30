<script setup lang="ts">
import type { ExtensionReview } from '@buddy-shared/extensions/extensionApi'
import type { FileOpeningChoice, FileOpeningReviewChoice } from '@buddy-shared/files/fileOpening'
import { Warning20Regular } from '@vicons/fluent'
import { NAlert, NButton, NCheckbox, NEllipsis, NModal, NTag } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopPluginIcon from '@/shared/ui/icon/DesktopPluginIcon.vue'
import { extensionDisplay } from '../extensionDisplay'
import { extensionLabels } from '../extensionLabels'
import DesktopExtensionFileAssociations from './DesktopExtensionFileAssociations.vue'
import DesktopExtensionReviewCapabilities from './DesktopExtensionReviewCapabilities.vue'
import DesktopExtensionReviewPermissions from './DesktopExtensionReviewPermissions.vue'

const props = defineProps<{ review: ExtensionReview, language: string, busy: boolean }>()
const emit = defineEmits<{ cancel: [], install: [applyUpdate: boolean, choices: FileOpeningChoice[], acceptUnverified: boolean] }>()
const display = computed(() => extensionDisplay(props.review.manifest, props.language))
const labels = computed(() => extensionLabels(props.language))
const english = computed(() => props.language === 'en-US')
const applyUpdate = shallowRef(true)
const acceptedRisk = shallowRef(false)
const unverified = computed(() => !!props.review.source?.mismatch)
const canInstall = computed(() => !props.busy && (!unverified.value || acceptedRisk.value))
const associations = computed(() => props.review.fileAssociations ?? [])
const skills = computed(() => props.review.manifest.contributes.skills.map(skill => ({
  id: skill.id,
  name: skill.path.split('/').at(-2)!,
})))
const dependencies = computed(() => Object.entries(props.review.manifest.dependencies))
const selectedAssociations = shallowRef(initialAssociations())
watch(() => props.review.token, () => {
  selectedAssociations.value = initialAssociations()
  applyUpdate.value = true
  acceptedRisk.value = false
})
function initialAssociations(): FileOpeningChoice[] {
  const selected = new Map<string, FileOpeningReviewChoice>()
  for (const choice of associations.value) {
    const key = `${choice.extension}:${choice.location}`
    if (choice.providerId === choice.currentProviderId || (choice.requestDefault && !selected.has(key)))
      selected.set(key, choice)
  }
  return [...selected.values()]
    .map(({ extension, location, providerId }) => ({ extension, location, providerId }))
}
function install() {
  if (!canInstall.value)
    return
  const changes = selectedAssociations.value.filter(selected => associations.value.some(choice => choice.extension === selected.extension && choice.location === selected.location && choice.providerId === selected.providerId && choice.currentProviderId !== selected.providerId))
  emit('install', applyUpdate.value, changes, unverified.value && acceptedRisk.value)
}
const source = computed(() => props.review.development ? (english.value ? 'Development folder' : '开发目录') : props.review.source ? (english.value ? 'Lexora Marketplace' : 'Lexora 插件市场') : (english.value ? 'Local package' : '本地插件包'))
</script>

<template>
  <NModal
    show
    preset="card"
    :title="english ? (review.currentVersion ? 'Update plugin' : 'Install plugin') : (review.currentVersion ? '更新插件' : '安装插件')"
    class="extension-install-review"
    content-class="min-h-0 overflow-y-auto overscroll-contain"
    data-testid="extension-install-review"
    @update:show="value => { if (!value) emit('cancel') }"
  >
    <div class="flex items-center gap-3">
      <span class="grid shrink-0 w-[44px] h-[44px] place-items-center rounded-[10px] text-nav-foreground bg-nav-selected" aria-hidden="true">
        <DesktopPluginIcon :src="review.iconUrl" :size="28" />
      </span>
      <div class="min-w-0">
        <h2 class="m-0 text-fg text-[18px] font-semibold leading-[1.45] [overflow-wrap:anywhere]">
          {{ display.name }}
        </h2>
        <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
          <NEllipsis class="max-w-[220px]">
            {{ review.manifest.author || (english ? 'Author not provided' : '未提供作者') }}
          </NEllipsis>
          <span class="[font-variant-numeric:tabular-nums]">
            <template v-if="review.currentVersion">{{ review.currentVersion }} → </template>{{ review.manifest.version }}
          </span>
          <NTag size="small" :bordered="false">
            {{ source }}
          </NTag>
        </div>
      </div>
    </div>
    <p v-if="display.description" class="mt-3 mb-0 text-muted text-[13px] leading-[1.65] [overflow-wrap:anywhere]">
      {{ display.description }}
    </p>

    <NAlert v-if="unverified" class="mt-4" type="warning" :title="english ? 'Plugin contents differ from the catalog' : '插件内容与目录记录不一致'" data-testid="extension-verification-warning">
      <p class="m-0">
        {{ english ? 'This package may have been republished or tampered with. Its contents no longer match the catalog record. Review the permissions below and only continue if you trust this package.' : '这个安装包可能被重新发布或篡改，实际内容与目录收录时不同。请检查下方实际申请的权限，仅在信任这份安装包时继续。' }}
      </p>
      <NCheckbox v-model:checked="acceptedRisk" class="mt-3" :disabled="busy" data-testid="extension-accept-unverified">
        {{ english ? 'I understand the risk and still want to install this package' : '我已了解风险，仍要安装这份插件包' }}
      </NCheckbox>
    </NAlert>

    <section class="mt-4" data-testid="extension-execution-scope">
      <h3 class="m-0 text-[13px] font-semibold leading-[1.6] text-fg">
        {{ english ? 'Execution lifetime' : '运行范围' }}
        <NTag v-if="review.currentVersion && review.previousExecutionScope !== undefined && review.previousExecutionScope !== review.manifest.executionScope" size="small" :bordered="false" class="ml-2">
          {{ english ? 'Changed' : '已变更' }}
        </NTag>
      </h3>
      <p class="mt-1 mb-0 text-[13px] text-muted leading-[1.65]">
        {{ review.manifest.executionScope === 'service'
          ? (english ? 'May continue serving an active task after Desktop closes. Starts on demand and stops when no task or view is using it. Window and selection actions still require Desktop.' : '桌面关闭后，可继续为正在执行的任务提供能力。按需启动，无任务或界面使用时停止。窗口和选区操作仍需桌面。')
          : (english ? 'Runs while Desktop is open. Closing Desktop cancels its active calls and timers.' : '在桌面打开期间运行，关闭桌面会取消其在途调用并停止定时器。') }}
      </p>
    </section>

    <DesktopExtensionReviewCapabilities
      :key="review.token"
      :review="review" :language="language" :busy="busy"
    />

    <section v-if="skills.length" class="mt-4" data-testid="extension-included-skills">
      <div class="flex flex-wrap items-start gap-x-4 gap-y-2">
        <h3 class="m-0 w-[112px] shrink-0 text-[13px] font-medium leading-[1.8] text-muted">
          {{ english ? 'Skills' : '技能' }}
        </h3>
        <ul class="m-0 p-0 flex flex-1 flex-wrap gap-1.5 list-none">
          <li v-for="skill in skills" :key="skill.id" class="min-w-0 max-w-full">
            <span class="inline-block max-w-full rounded-[4px] border border-solid border-border bg-subtle px-2 py-0.5 text-[12px] leading-[1.6] text-fg [overflow-wrap:anywhere]">{{ skill.name }}</span>
          </li>
        </ul>
      </div>
    </section>

    <DesktopExtensionReviewPermissions class="mt-5" :review="review" :language="language" />

    <DesktopExtensionFileAssociations
      v-if="associations.length"
      v-model="selectedAssociations"
      class="mt-5 border-t border-t-solid border-t-border pt-4"
      :associations="associations" :language="language" :busy="busy"
    />

    <section v-if="dependencies.length" class="mt-4">
      <h3 class="m-0 mb-2 text-[13px] font-semibold leading-[1.6] text-fg">
        {{ labels.dependencies }}
      </h3>
      <ul class="m-0 p-0 grid gap-1 list-none">
        <li v-for="[id, range] in dependencies" :key="id" class="text-fg text-[12px] leading-[1.6] [overflow-wrap:anywhere]">
          {{ id }} <span class="text-muted">{{ range }}</span>
        </li>
      </ul>
    </section>

    <div v-if="review.currentVersion" class="mt-4 border-t border-t-solid border-t-border pt-4">
      <NCheckbox v-model:checked="applyUpdate" :disabled="busy">
        {{ labels.applyAfterInstall }}
      </NCheckbox>
      <NAlert v-if="applyUpdate && review.replacesMessageChannels" type="warning" class="mt-2" data-testid="extension-channel-revocation">
        {{ labels.channelRevocation }}
      </NAlert>
      <p v-else-if="applyUpdate" class="mt-1 mb-0 text-[12px] text-muted leading-[1.6]">
        {{ labels.applyUpdateHint }}
      </p>
    </div>

    <template #footer>
      <div class="flex items-center justify-end gap-3">
        <p v-if="!unverified" class="m-0 mr-auto flex min-w-0 flex-1 items-start gap-1.5 text-[12px] font-medium text-warning leading-[1.6]">
          <DesktopIcon class="mt-0.5 shrink-0" :component="Warning20Regular" :size="16" aria-hidden="true" />
          {{ english ? 'Only install plugins from sources you trust.' : '请确认你信任此插件的来源。' }}
        </p>
        <NButton @click="emit('cancel')">
          {{ labels.cancel }}
        </NButton>
        <NButton :type="unverified ? 'warning' : 'primary'" :disabled="!canInstall" data-testid="extension-confirm-install" @click="install">
          {{ unverified ? (english ? 'Install anyway' : '仍然安装') : review.currentVersion ? (applyUpdate ? labels.updateAndApply : labels.update) : labels.confirm }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped lang="scss">
:global(.extension-install-review) {
  width: min(720px, calc(100vw - 32px));
  max-height: calc(100dvh - 48px);
  border-radius: 12px;
}

.extension-install-review {
  :deep(.n-card-header) {
    flex-shrink: 0;
    padding: 20px 24px 16px;
  }

  :deep(.n-card-header__main) {
    font-size: 16px;
    font-weight: 600;
  }

  :deep(.n-card-content) {
    padding: 4px 24px 20px;
  }

  :deep(.n-card__footer) {
    flex-shrink: 0;
    padding: 14px 24px;
    border-top: 1px solid var(--buddy-border-subtle);
  }
}
</style>
