import type { DesktopAppInfo, DesktopNavigationLayout } from '@buddy-electron/shared/desktopApi'
import type { Ref } from 'vue'
import type { useDesktopLifecycle } from '../bootstrap/useDesktopLifecycle'
import type { DesktopNavigation } from '../bootstrap/useDesktopNavigation'
import type { NotificationCenterStore } from '@/modules/notifications'
import type { DesktopOnboarding, FeatureDiscovery } from '@/modules/onboarding'
import type { ShortcutSettings } from '@/modules/settings/contracts'
import type { TaskChatWorkspace, TaskIndex, TaskResourcePanel } from '@/modules/tasks/contracts'
import type { DesktopNavigationEntry } from '@/shared/navigation/desktopPages'
import type { ResolvedUserProfile } from '@/shared/ui/profile/userProfile'

export interface DesktopShellBindings {
  onboarding: DesktopOnboarding
  featureDiscovery: FeatureDiscovery
  appInfo: Readonly<Ref<DesktopAppInfo | null>>
  navigationLayout: Readonly<Ref<DesktopNavigationLayout>>
  contextPanelGlobal: Readonly<Ref<boolean>>
  pages: { current: Readonly<Ref<string>>, navigation: Readonly<Ref<DesktopNavigationEntry[]>> }
  lifecycle: ReturnType<typeof useDesktopLifecycle>
  navigation: Pick<DesktopNavigation, 'navigate' | 'openNotification' | 'openSearchHit'>
  notifications: Pick<NotificationCenterStore, 'items' | 'isLoading' | 'unseenCount' | 'load' | 'markAllSeen'>
  userProfile: Readonly<Ref<ResolvedUserProfile>>
  resourceContext: TaskChatWorkspace['context']
  resources: TaskResourcePanel
  shortcuts: ShortcutSettings
  taskIndex: TaskIndex
  toggleAppSidebar: () => void
  workbench: import('../workbench/desktopWorkbenchContext').DesktopWorkbench
}
