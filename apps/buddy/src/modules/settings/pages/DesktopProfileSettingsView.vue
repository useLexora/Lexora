<script setup lang="ts">
import { DESKTOP_PROFILE_AVATAR_MAX_BYTES } from '@buddy-electron/shared/desktopApi'
import { NButton, NInput, useMessage } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopAccountAvatar from '@/shared/ui/profile/DesktopAccountAvatar.vue'
import { resolveUserProfile } from '@/shared/ui/profile/userProfile'
import DesktopSettingsModuleLayout from '../layouts/DesktopSettingsModuleLayout.vue'
import { useSettingsContext } from '../settingsContext'
import { useSettingMutation } from '../state/useSettingMutation'
import DesktopCloudAccountRow from '../widgets/profile/DesktopCloudAccountRow.vue'
import DesktopSettingRow from '../widgets/shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../widgets/shared/DesktopSettingsGroup.vue'

const { applicationSettings, appInfo } = useSettingsContext()
const { config, language, updateSettings } = applicationSettings
const { t } = useBuddyI18n(language)
const message = useMessage()
const profile = computed(() => resolveUserProfile(config.value?.desktop.profile, appInfo.value))
const savedName = computed(() => config.value?.desktop.profile.userName ?? '')
const nameDraft = shallowRef<string | null>(null)
const editButton = useTemplateRef('editButton')
const avatarInput = useTemplateRef<HTMLInputElement>('avatarInput')
const avatarTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const reading = shallowRef(false)
const { pending, save } = useSettingMutation<'avatar' | 'userName'>(updateSettings, () => message.error(t('desktop.account.saveFailed')))
const avatarBusy = computed(() => reading.value || pending.value.has('avatar'))
const savingName = computed(() => pending.value.has('userName'))
const nameChanged = computed(() => nameDraft.value !== null && nameDraft.value.trim() !== savedName.value)

async function finishEdit() {
  if (savingName.value)
    return
  nameDraft.value = null
  await nextTick()
  editButton.value?.$el.focus()
}

async function saveName() {
  if (nameDraft.value === null || !nameChanged.value || savingName.value)
    return
  const userName = nameDraft.value.trim()
  if (await save('userName', { desktop: { profile: { userName } } }))
    await finishEdit()
}

function saveAvatar(avatar: string) {
  return save('avatar', { desktop: { profile: { avatar } } })
}

async function selectAvatar() {
  const input = avatarInput.value
  const file = input?.files?.[0]
  if (!input || !file || avatarBusy.value)
    return
  input.value = ''
  if (!avatarTypes.includes(file.type)) {
    message.error(t('desktop.settings.welcomeImageInvalid'))
    return
  }
  if (file.size > DESKTOP_PROFILE_AVATAR_MAX_BYTES) {
    message.error(t('desktop.account.avatarTooLarge'))
    return
  }
  reading.value = true
  const image = new Image()
  try {
    image.src = `data:${file.type};base64,${(await file.bytes()).toBase64()}`
    await image.decode()
  }
  catch {
    message.error(t('desktop.settings.welcomeImageInvalid'))
    return
  }
  finally {
    reading.value = false
  }
  await saveAvatar(image.src)
}
</script>

<template>
  <DesktopSettingsModuleLayout>
    <section v-if="config" class="grid gap-[0.8rem] [container-type:inline-size]">
      <h2 class="m-0 text-[0.92rem]">
        {{ t('desktop.account.basicInfo') }}
      </h2>
      <DesktopSettingsGroup>
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-b-solid border-b-border px-[0.9rem] py-[0.75rem]">
          <div class="flex min-w-0 items-center gap-3">
            <DesktopAccountAvatar size="large" :avatar-url="profile.avatarUrl" :initials="profile.initials" />
            <strong class="truncate text-fg">{{ profile.userName }}</strong>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <input ref="avatarInput" type="file" class="hidden" :accept="avatarTypes.join(',')" @change="selectAvatar">
            <NButton size="small" :disabled="avatarBusy" @click="avatarInput?.click()">
              {{ t('desktop.account.changeAvatar') }}
            </NButton>
            <NButton size="small" quaternary :disabled="avatarBusy || !profile.isCustomAvatar" @click="saveAvatar('')">
              {{ t('desktop.account.resetAvatar') }}
            </NButton>
          </div>
        </div>
        <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.account.userName')" :description="t('desktop.account.userNameHelp')">
          <div v-if="nameDraft === null" class="flex min-w-0 items-center justify-end gap-3">
            <span class="truncate text-fg">{{ profile.userName }}</span>
            <NButton ref="editButton" size="small" @click="nameDraft = savedName">
              {{ t('common.edit') }}
            </NButton>
          </div>
          <div v-else class="flex min-w-0 items-center gap-2" @keydown.esc.stop="!$event.isComposing && finishEdit()">
            <NInput
              v-model:value="nameDraft" class="min-w-0 flex-1" :input-props="controlAttrs" :maxlength="30" clearable autofocus
              :placeholder="profile.systemDisplayName || profile.systemUsername || t('desktop.account.userNamePlaceholder')"
              :disabled="savingName" @keydown.enter.stop="!$event.isComposing && saveName()"
            />
            <NButton size="small" type="primary" :disabled="!nameChanged" :loading="savingName" @click="saveName">
              {{ t('common.save') }}
            </NButton>
            <NButton size="small" :disabled="savingName" @click="finishEdit">
              {{ t('common.cancel') }}
            </NButton>
          </div>
        </DesktopSettingRow>
      </DesktopSettingsGroup>
      <DesktopSettingsGroup>
        <DesktopCloudAccountRow />
      </DesktopSettingsGroup>
    </section>
  </DesktopSettingsModuleLayout>
</template>
