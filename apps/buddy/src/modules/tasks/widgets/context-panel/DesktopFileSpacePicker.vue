<script setup lang="ts">
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { getActiveSpaceDirectories } from '@buddy-shared/spaces/spaceApi'
import { NModal, NScrollbar } from 'naive-ui'
import { computed, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSpaceIcon from '../space/DesktopSpaceIcon.vue'

const props = defineProps<{
  spaces: readonly LocalSpace[]
  language: BuddyLocale
  overlayTarget?: HTMLElement
}>()
const emit = defineEmits<{ select: [spaceId: string, directoryId: string] }>()
const show = defineModel<boolean>('show', { required: true })
const { t } = useBuddyI18n(() => props.language)

const pickerId = useId()
const groups = computed(() => props.spaces.flatMap((space) => {
  const directories = getActiveSpaceDirectories(space).map(({ id, root }) => ({
    id,
    segments: root.split(root.startsWith('/') ? /(?<=\/)/ : /(?<=[\\/])/),
  }))
  if (!directories.length)
    return []
  const sections = Object.groupBy(directories, directory => directory.id === space.primaryDirectory?.id ? 'primary' : 'additional')
  return [{ id: `${pickerId}-${space.id}`, space, sections }]
}))

function select(spaceId: string, directoryId: string) {
  emit('select', spaceId, directoryId)
  show.value = false
}
</script>

<template>
  <NModal
    v-model:show="show"
    :to="overlayTarget"
    preset="card"
    :aria-labelledby="pickerId"
    :style="{ width: 'min(540px, calc(100vw - 2rem))' }"
    :content-style="{ padding: '0 8px 20px 20px' }"
  >
    <template #header>
      <span :id="pickerId">{{ t('desktop.tasks.selectSpaceDirectory') }}</span>
    </template>
    <NScrollbar
      class="desktop-file-space-picker max-h-[min(560px,_72vh)]"
      container-class="overscroll-contain"
      content-class="grid grid-cols-1 gap-3 pr-3"
      data-testid="file-space-picker"
    >
      <fieldset v-for="{ id, space, sections } in groups" :key="space.id" class="m-0 min-w-0 border border-solid border-border-strong rounded-control px-2 pb-[7px] pt-[3px]">
        <legend :id="id" class="max-w-full px-2 text-[14px] font-600 leading-[22px] text-fg">
          <span class="flex items-center gap-[7px] [overflow-wrap:anywhere]">
            <DesktopSpaceIcon class="flex-none text-accent-text" :icon="space.icon" :icon-color="space.iconColor" :size="20" />
            {{ space.name }}
          </span>
        </legend>
        <div
          v-for="(directories, kind, index) in sections" :key="kind"
          class="grid grid-cols-[clamp(62px,22%,76px)_minmax(0,1fr)] items-start"
          :class="{ 'mt-[3px] border-t border-t-solid border-border pt-[3px]': index > 0 }"
        >
          <span
            :id="`${id}-${kind}`" class="pl-2 pt-[10px] text-[13px] leading-[22px]"
            :class="kind === 'primary' ? 'font-500 text-accent-text' : 'text-muted'"
          >
            {{ t(kind === 'primary' ? 'desktop.context.directoryPrimary' : 'desktop.context.directoryAdditional') }}
          </span>
          <div class="min-w-0">
            <button
              v-for="directory in directories" :key="directory.id"
              class="desktop-file-space-picker__space block w-full cursor-pointer border-0 rounded-icon bg-transparent p-[10px] text-left hover:bg-hover ui-focus-ring"
              type="button"
              :aria-labelledby="`${id} ${id}-${kind} ${id}-path-${directory.id}`"
              @click="select(space.id, directory.id)"
            >
              <span :id="`${id}-path-${directory.id}`" class="block whitespace-pre-wrap font-mono text-[14px] leading-[22px] text-muted">
                <span
                  v-for="(segment, segmentIndex) in directory.segments" :key="segmentIndex"
                  class="inline-block max-w-full align-top [word-break:keep-all] [overflow-wrap:anywhere] last:font-600 last:text-strong"
                >{{ segment }}</span>
              </span>
            </button>
          </div>
        </div>
      </fieldset>
      <div v-if="!groups.length" class="py-4 px-3 text-muted">
        {{ t('desktop.context.noFileDirectories') }}
      </div>
    </NScrollbar>
  </NModal>
</template>
