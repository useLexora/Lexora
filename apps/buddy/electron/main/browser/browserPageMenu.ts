import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'
import type { DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import { browserNavigationTarget } from './BrowserSecurityPolicy'

export const browserMenuLabels = {
  'en-US': {
    browser: 'Browser',
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    stop: 'Stop loading',
    copy: 'Copy',
    copyLink: 'Copy link address',
    newTab: 'Open link in new tab',
    externalLink: 'Open link in default browser',
    externalPage: 'Open page in default browser',
    address: 'View page address',
    copyAddress: 'Copy page address',
    find: 'Find in page',
    previous: 'Previous match',
    next: 'Next match',
    close: 'Close',
    return: 'Return to workbench and continue task',
  },
  'zh-CN': {
    browser: '浏览器',
    back: '后退',
    forward: '前进',
    reload: '刷新',
    stop: '停止加载',
    copy: '复制',
    copyLink: '复制链接地址',
    newTab: '在新标签页打开链接',
    externalLink: '用默认浏览器打开链接',
    externalPage: '用默认浏览器打开网页',
    address: '查看网页地址',
    copyAddress: '复制网页地址',
    find: '在网页中查找',
    previous: '上一个匹配项',
    next: '下一个匹配项',
    close: '关闭',
    return: '收回工作台并继续任务',
  },
}

export type BrowserMenuAction = 'copy' | 'copy-address' | 'external' | 'new-tab' | 'back' | 'forward' | 'reload' | 'stop' | 'find'

type Context = Pick<ContextMenuParams, 'isEditable' | 'formControlType' | 'linkURL' | 'selectionText'> & { editFlags: Pick<ContextMenuParams['editFlags'], 'canCopy'> }

export function browserPageMenu(state: DesktopBrowserState, params: Context, language: keyof typeof browserMenuLabels, run: (action: BrowserMenuAction, url?: string) => void): MenuItemConstructorOptions[] {
  const text = browserMenuLabels[language]
  const items: MenuItemConstructorOptions[] = []
  const plain = !params.isEditable && params.formControlType === 'none'
  const url = browserNavigationTarget(state.url)
  const link = plain && params.linkURL.length <= 32_768 && browserNavigationTarget(params.linkURL)
  const external = state.profileMode === 'default'
  if (plain && params.editFlags.canCopy && params.selectionText)
    items.push({ label: text.copy, click: () => run('copy') })
  if (link) {
    if (url)
      items.push({ label: text.newTab, click: () => run('new-tab', link) })
    items.push({ label: text.copyLink, click: () => run('copy-address', link) })
    if (external)
      items.push({ label: text.externalLink, click: () => run('external', link) })
  }
  if (items.length)
    items.push({ type: 'separator' })
  items.push(
    { label: text.back, enabled: state.canGoBack, click: () => run('back') },
    { label: text.forward, enabled: state.canGoForward, click: () => run('forward') },
    state.status === 'loading' ? { label: text.stop, click: () => run('stop') } : { label: text.reload, click: () => run('reload') },
    { label: text.find, enabled: state.status === 'ready', click: () => run('find') },
  )
  if (url && plain && !params.linkURL) {
    items.push({ label: text.copyAddress, click: () => run('copy-address', url) })
    if (external)
      items.push({ label: text.externalPage, click: () => run('external', url) })
  }
  return items
}
