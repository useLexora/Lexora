<script setup lang="ts">
import type { DesktopAppInfo } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NModal, useMessage } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

const props = defineProps<{ language: BuddyLocale, appInfo: DesktopAppInfo | null }>()
const preview = defineModel<string | null>({ required: true })
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const busy = shallowRef(false)
const refreshHint = computed(() => {
  const info = props.appInfo
  if (!info?.isPackaged || info.runtimeProfile !== 'stable')
    return ''
  return t(`desktop.settings.appIcon.refresh.${info.platform}`)
})

async function restart() {
  if (busy.value)
    return false
  busy.value = true
  try {
    await requireDesktopApi().storage.restart()
  }
  catch {
    message.error(t('desktop.settings.appIcon.restartFailed'))
    return false
  }
  finally { busy.value = false }
}
</script>

<template>
  <NModal
    :show="!!preview" preset="dialog" :show-icon="false" :title="t('desktop.settings.appIcon.restartTitle')"
    :aria-label="t('desktop.settings.appIcon.restartTitle')" :negative-text="t('desktop.settings.appIcon.later')"
    :positive-text="t('desktop.settings.appIcon.restartApp')" :loading="busy"
    :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy" @update:show="preview = null" @positive-click="restart"
  >
    <div class="flex items-center gap-3">
      <img v-if="preview" class="size-11 shrink-0 rounded-[18%]" :src="preview" alt="" draggable="false">
      <div class="grid min-w-0 gap-0.5">
        <span>{{ t('desktop.settings.appIcon.restartDescription') }}</span>
        <span>{{ t('desktop.settings.appIcon.restartScope') }}</span>
      </div>
    </div>
    <p v-if="refreshHint" class="mb-0 mt-3 text-xs text-muted leading-5">
      {{ refreshHint }}
    </p>
  </NModal>
</template>
