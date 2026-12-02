import type { LexoraConfig, LexoraConfigPatch } from '@buddy-electron/shared/desktopApi'
import type { DeepReadonly } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ModelProvidersStore } from '@/modules/models'

export interface ApplicationSettingsProps {
  config: DeepReadonly<LexoraConfig> | null
  error: string | null
  language: BuddyLocale
  updateSettings: (patch: LexoraConfigPatch) => Promise<boolean>
  /** Optional so existing settings callers keep working when the model catalog is not needed. */
  providerSettings?: ModelProvidersStore
}
