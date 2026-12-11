import type { InjectionKey } from 'vue'
import type { ContentWindow } from '@/platform/desktop/contentWindows'

export const workbenchWindowTargetKey: InjectionKey<(viewId: string) => ContentWindow | null> = Symbol('workbench-window-target')
