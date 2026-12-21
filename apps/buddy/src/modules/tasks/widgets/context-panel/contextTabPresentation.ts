import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { ContextPanelTab, TaskContextTab } from '../../model/context-panel/taskContextPanel'
import type { BuddyTranslate } from '@/i18n/buddyI18n'

export function presentContextTab(tab: TaskContextTab, state: DesktopBrowserState | undefined, detached: boolean, t: BuddyTranslate): ContextPanelTab {
  const common = { id: tab.id, pinned: tab.pinned }
  switch (tab.kind) {
    case 'view': return { ...common, title: tab.label, dirty: tab.dirty, icon: 'file' }
    case 'artifact': return { ...common, title: tab.artifact.name, icon: tab.artifact.kind === 'directory' ? 'folder' : 'file', fileName: tab.artifact.name }
    case 'files': {
      const label = t('desktop.context.files')
      return { ...common, title: tab.rootName || label, tooltip: tab.rootName ? `${label} · ${tab.rootName}` : undefined, icon: 'folder' }
    }
    case 'changes': return { ...common, title: t('desktop.context.changes'), icon: 'changes' }
    case 'terminal': return { ...common, title: t('desktop.context.terminal'), tooltip: tab.cwd ? t('desktop.terminal.startDirectory', { path: tab.cwd }) : undefined, icon: 'terminal' }
    case 'browser': {
      const title = !state || state.url === 'about:blank'
        ? tab.restore?.title || (tab.restore?.kind === 'web' ? new URL(tab.restore.url).hostname : t('desktop.context.browserNewTab'))
        : state.title.trim() || t('desktop.context.browser')
      const favicon = state && !state.error && state.status !== 'error' && /^https?:\/\//.test(state.url) ? state.favicon : undefined
      return { ...common, title: detached ? t('desktop.context.browserWindowTab', { title }) : title, icon: 'browser', favicon }
    }
  }
}
