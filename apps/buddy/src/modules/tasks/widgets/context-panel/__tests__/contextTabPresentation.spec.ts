import type { TaskFilesContextTab } from '../../../model/context-panel/taskContextPanel'
import { describe, expect, it } from 'vitest'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { presentContextTab } from '../contextTabPresentation'

const { t } = useBuddyI18n('zh-CN')

function present(path: string, rootName = 'workspace') {
  const tab: TaskFilesContextTab = {
    id: 'files:example',
    kind: 'files',
    scope: 'independent',
    pinned: true,
    rootName,
    target: { spaceId: 'space', directoryId: 'directory', revision: 1, path },
  }
  return presentContextTab(tab, undefined, false, t)
}

describe('file explorer tabs', () => {
  it.each(['docs/report.md', 'docs\\report.md', 'report.md'])('shows the selected filename and retains the path for %s', (path) => {
    expect(present(path)).toEqual({ id: 'files:example', pinned: true, title: 'report.md', icon: 'file', fileName: 'report.md', tooltip: path })
  })

  it('keeps the directory title and fallback when there is no selection', () => {
    expect(present('')).toMatchObject({ title: 'workspace', icon: 'folder', tooltip: '文件 · workspace' })
    expect(present('', '')).toMatchObject({ title: '文件', icon: 'folder' })
  })
})
