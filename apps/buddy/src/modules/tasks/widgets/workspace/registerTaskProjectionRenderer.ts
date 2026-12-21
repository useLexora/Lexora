import type { BuddySummary } from '@buddy-shared/buddies/buddyApi'
import type { GlobalThemeOverrides } from 'naive-ui'
import type { Ref } from 'vue'
import type { DesktopUiContext } from '@/shared/ui/desktopUiContext'
import { h, render } from 'vue'
import { registerTaskDragProjection } from '@/platform/desktop/taskDragProjection'
import { captureTaskTranscript } from '../transcript/taskTranscriptProjection'
import DesktopTaskDragProjection from './DesktopTaskDragProjection.vue'

export function registerTaskProjectionRenderer(ui: DesktopUiContext, profiles: ReadonlyMap<string, BuddySummary>, theme: Readonly<Ref<GlobalThemeOverrides>>) {
  return registerTaskDragProjection((host, title, view, ownerDocument) => {
    render(h(DesktopTaskDragProjection, { host, ownerDocument, title, profiles, ui, themeOverrides: theme.value, transcript: captureTaskTranscript(view) }), host)
    return () => render(null, host)
  })
}
