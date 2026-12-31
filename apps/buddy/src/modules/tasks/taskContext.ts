import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { BrowserSource } from '@buddy-shared/browser/session'
import type { Ref } from 'vue'
import type { TaskCapability, TaskMessageTarget, TaskResourcePanel, TaskResultIntent } from './contracts'
import type { TaskFilesContextTab } from './model/context-panel/taskContextPanel'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { createInjectionState } from '@vueuse/core'

export interface TaskEnvironment {
  browser: LexoraDesktopApi['browser']
  preferredBrowserSource?: Readonly<Ref<BrowserSource>>
  browserGuests: DesktopBrowserGuestSurfaceHost
  clipboard: LexoraDesktopApi['clipboard']
  notificationTarget: Readonly<Ref<TaskMessageTarget | null>>
  resultIntent: Readonly<Ref<TaskResultIntent | null>>
  unseenAutomationRuns: Readonly<Ref<ReadonlyMap<string, ReadonlySet<string>>>>
  resources: TaskResourcePanel
  remoteProgramTarget: (view?: WorkbenchView, owner?: TaskFilesContextTab) => TaskFilesContextTab['target'] | undefined
}

export interface TaskContext extends TaskEnvironment {
  startTask?: (spaceId?: string | null) => Promise<void>
  tasks: TaskCapability
}

const [useProvideTaskEnvironment, injectTaskEnvironment] = createInjectionState((context: TaskEnvironment) => context)
export { useProvideTaskEnvironment }
export function useTaskEnvironment(): TaskEnvironment {
  const context = injectTaskEnvironment()
  if (!context)
    throw new Error('Task environment is unavailable')
  return context
}

const [useProvideTaskContext, injectTaskContext] = createInjectionState(
  (context: TaskContext) => context,
)

export { useProvideTaskContext }

export function useTaskContext(): TaskContext {
  const context = injectTaskContext()
  if (!context)
    throw new Error('Task context is unavailable')
  return context
}
