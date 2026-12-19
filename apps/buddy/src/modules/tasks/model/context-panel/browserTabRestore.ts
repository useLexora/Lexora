import type { DesktopBrowserState } from '@buddy-shared/browser/browserDesktopApi'
import type { TaskBrowserContextTab } from './taskContextPanel'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { isSensitiveBrowserParameter } from '@buddy-shared/browser/browserUrlPrivacy'
import { taskFileTargetSchema } from '@buddy-shared/files/taskFileApi'
import { z } from 'zod'

function restorableUrl(raw: string): string | null {
  const url = URL.parse(raw)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || raw.length > 4096)
    return null
  if (url.hash && (!/^#[\w./-]{1,128}$/.test(url.hash) || isSensitiveBrowserParameter('', url.hash.slice(1))))
    url.hash = ''
  for (const [key, value] of [...url.searchParams]) {
    if (isSensitiveBrowserParameter(key, value))
      url.searchParams.delete(key)
  }
  return url.href
}

const title = z.string().max(512).optional()
export const browserRestoreSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('web'), url: z.string().refine(value => restorableUrl(value) === value), title }),
  z.object({ kind: z.literal('file'), target: taskFileTargetSchema, title }),
  z.object({ kind: z.literal('artifact'), artifactId: z.string().min(1).max(256), title }),
  z.object({ kind: z.literal('selection'), path: taskFileTargetSchema.shape.path, title }),
])
export type BrowserRestore = z.infer<typeof browserRestoreSchema>
export type BrowserLocalRestore = Exclude<BrowserRestore, { kind: 'web' }>

export function browserTaskId(tab: TaskBrowserContextTab) {
  return tab.conversationId ?? (tab.scope.startsWith('task:') ? tab.scope.slice(5) : null)
}

export function snapshotBrowserTab(tab: TaskBrowserContextTab, state?: DesktopBrowserState): TaskBrowserContextTab | null {
  if (tab.browserKey?.startsWith('agent:') || tab.browserKey?.startsWith(INCOGNITO_TAB_PREFIX) || state?.owner || state?.profileMode === 'incognito')
    return null
  if (!state || state.url === 'about:blank')
    return tab
  if (state.url.startsWith('file:')) {
    if (state.status !== 'ready')
      return tab
    return tab.restore && tab.restore.kind !== 'web' ? { ...tab, restore: { ...tab.restore, title: state.title } } : { ...tab, restore: undefined }
  }
  const url = restorableUrl(state.url)
  return { ...tab, restore: url ? { kind: 'web', url, title: url === state.url && state.status === 'ready' ? state.title : undefined } : undefined }
}
