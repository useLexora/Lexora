import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'

import { describe, expect, it } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { createFileTreeView } from '@/modules/tasks/model/context-panel/fileTreeView'
import { readContextTab } from '@/modules/tasks/model/context-panel/readContextTab'
import { createTaskPanel } from './contextPanelFixture'

describe('useTaskContextPanel', () => {
  it('reuses a bound file tab for explicit file and directory locations without opening directories as files', () => {
    const space = fileSpace()
    const panel = createTaskPanel({ spaces: shallowRef([space]), activeSpace: shallowRef(space) })
    panel.openFiles(space.id)
    const tab = panel.activeTab.value!
    if (tab.kind !== 'files')
      throw new Error('Expected files tab')
    panel.locateFile({ ...tab.target, path: 'src/report.md' }, 'file')
    expect(panel.allTabs.value).toHaveLength(1)
    expect(panel.activeTab.value).toMatchObject({ id: tab.id, target: { path: 'src/report.md' }, treeTarget: { path: 'src/report.md', kind: 'file' } })
    panel.locateFile({ ...tab.target, path: 'src' }, 'directory')
    expect(panel.allTabs.value).toHaveLength(1)
    expect(panel.activeTab.value).toMatchObject({ id: tab.id, documents: ['src/report.md'], target: { path: 'src/report.md' }, treeTarget: { path: 'src', kind: 'directory' } })
    expect(readContextTab(panel.activeTab.value)).toEqual(panel.activeTab.value)
    panel.selectFile(tab.id, 'src/manual.md')
    expect(panel.activeTab.value).toMatchObject({ target: { path: 'src/manual.md' }, documents: ['src/report.md', 'src/manual.md'], treeTarget: undefined })
    expect(readContextTab(tab)).toEqual(tab)
  })

  it('updates only the matching view, key and path without persisting comparisons or replacing editable documents', () => {
    const space = fileSpace()
    const panel = createTaskPanel({ spaces: shallowRef([space]), activeSpace: shallowRef(space) })
    panel.openFiles(space.id)
    const id = panel.activeTab.value!.id
    const draft = { path: 'src/model.ts', group: 'extension', viewId: 'sidebar', key: 'draft', label: 'Draft', result: 'clean' } as const
    const saved = { ...draft, key: 'saved' }
    const otherPath = { ...draft, path: 'src/other.ts' }
    const otherView = { ...draft, viewId: 'another' }
    const updated = { ...draft, label: 'Updated', result: { before: 'old', after: 'new' } }
    for (const item of [draft, saved, otherPath, otherView, updated])
      expect(panel.selectComparison(id, item)).toBe(true)
    expect(panel.activeTab.value).toMatchObject({ target: { path: '' }, comparisons: { active: updated, items: [updated, saved, otherPath, otherView] } })
    panel.removeComparisons(id, [draft, otherPath, otherView])
    expect(panel.activeTab.value).toMatchObject({ comparisons: { active: saved, items: [saved] } })
    panel.selectFile(id, draft.path)
    expect(panel.activeTab.value).toMatchObject({ documents: [draft.path], comparisons: { items: [saved] } })
    panel.selectComparison(id, saved)
    const snapshot = panel.snapshot().tabs[0]
    expect(snapshot).toMatchObject({ documents: [draft.path], target: { path: draft.path } })
    expect(snapshot).not.toHaveProperty('comparisons')
    panel.removeComparisons(id, [saved])
    expect(panel.activeTab.value).toMatchObject({ target: { path: draft.path }, comparisons: undefined })
  })

  it('shares snapshot count and text budgets across file tabs, charging only the replacement and releasing closed items', () => {
    const space = fileSpace()
    const panel = createTaskPanel({ spaces: shallowRef([space]), activeSpace: shallowRef(space) })
    panel.openFiles(space.id)
    const first = panel.activeTab.value!.id
    const status = { path: 'a.ts', group: 'extension', viewId: 'one', key: 'base', label: 'Base', result: 'clean' } as const
    const side = 'x'.repeat(2 * 1024 * 1024)
    const large = { ...status, result: { before: side, after: side } }
    for (let i = 0; i < 4; i++)
      expect(panel.selectComparison(first, { ...large, key: String(i) })).toBe(true)
    expect(panel.selectComparison(first, { ...large, key: '0', label: 'Updated' })).toBe(true)
    panel.openFiles(space.id)
    const second = panel.activeTab.value!.id
    const extra = { ...status, viewId: 'two', result: { before: '', after: 'x' } }
    expect(panel.selectComparison(second, extra)).toBe(false)
    expect(panel.activeTab.value).not.toHaveProperty('comparisons')
    expect(panel.selectComparison(first, { ...status, key: '0' })).toBe(true)
    expect(panel.selectComparison(second, extra)).toBe(true)
    for (let i = 0; i < 59; i++)
      expect(panel.selectComparison(second, { ...status, viewId: 'two', key: String(i) })).toBe(true)
    const overflow = { ...status, key: 'overflow' }
    expect(panel.selectComparison(second, overflow)).toBe(false)
    expect(panel.activeTab.value).toMatchObject({ comparisons: { active: { key: '58' } } })
    expect(panel.selectComparison(second, { ...extra, label: 'Updated' })).toBe(true)
    panel.removeComparisons(second, [extra])
    expect(panel.selectComparison(second, overflow)).toBe(true)
  })

  it('restores legacy file tabs and bounds only the recoverable tree intent of invalid snapshots', () => {
    const space = fileSpace()
    const panel = createTaskPanel({ spaces: shallowRef([space]) })
    const target = { spaceId: space.id, directoryId: 'directory', revision: 1, path: 'src/file.ts' }
    const legacy = { kind: 'files', id: 'old', scope: 'draft:draft-new', target, rootName: 'workspace' }
    const paths = ['src', 'src', '/absolute', 'D:/data', 'C:relative', '\\\\network\\share', 'one/../two', 'bad//path', '\0', '~/user', './x', 'file:///secret', 'src/lib', 4]
    panel.restoreSnapshot({ tabs: [
      legacy,
      { ...legacy, id: 'damaged', treeView: 'invalid' },
      { ...legacy, id: 'bad', treeTarget: { path: '../escape', kind: 'directory' }, treeView: { treeWidth: -10, treeVisible: 1, sidebar: 'runtime', expandedKeys: paths, anchor: { key: '/outside', offset: 0 }, search: { query: 'private' } } },
      { ...legacy, id: 'over', treeView: { treeWidth: 90000, expandedKeys: Array.from({ length: 500 }, (_, i) => `dir-${i}`), sidebar: 'bad/input', anchor: { key: 'src', offset: 24 } } },
      { ...legacy, id: 'huge', treeView: { expandedKeys: ['a'.repeat(4096), 'b'.repeat(4096), 'c'.repeat(4096)] } },
      { ...legacy, id: 'absolute', target: { ...target, path: '/etc' } },
    ] })
    const tabs = panel.allTabs.value.filter(tab => tab.kind === 'files')
    expect(tabs.map(tab => tab.id)).toEqual(['old', 'damaged', 'bad', 'over', 'huge'])
    for (const tab of tabs.slice(0, 2)) {
      expect(tab.target.path).toBe('src/file.ts')
      expect(createFileTreeView(tab)).toEqual({ treeVisible: true, treeWidth: 234, expandedKeys: [], sidebar: 'files', anchor: null })
    }
    expect(tabs[2]!.treeTarget).toBeUndefined()
    expect(tabs[2]!.treeView).toEqual({ treeVisible: true, treeWidth: 120, expandedKeys: ['src', 'src/lib'], sidebar: 'files', anchor: null })
    expect(tabs[3]!.treeView).toMatchObject({ treeWidth: 1200, sidebar: 'files', anchor: null })
    expect(tabs[3]!.treeView?.expandedKeys).toHaveLength(32)
    expect(tabs[4]!.treeView?.expandedKeys).toHaveLength(2)
    expect(JSON.stringify(panel.snapshot())).not.toContain('private')
  })

  it('revalidates the binding on restore and ignores stale writes, changed identities and revoked roots', async () => {
    const ssh = { alias: 'fixture-host', identity: 'a'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }
    const space = { ...fileSpace(), ssh }
    const spaces = shallowRef<readonly LocalSpace[]>([space])
    const panel = createTaskPanel({ spaces })
    panel.openFiles(space.id)
    const original = panel.activeTab.value!
    if (original.kind !== 'files')
      throw new Error('Expected files tab')
    const state = { ...createFileTreeView(original), expandedKeys: ['src'], sidebar: 'example.git' }
    panel.updateTreeView(original, state)
    const snapshot = JSON.parse(JSON.stringify(panel.snapshot()))
    expect(JSON.stringify(snapshot)).not.toContain(ssh.alias)
    expect(JSON.stringify(snapshot)).not.toContain(ssh.identity)
    spaces.value = [{ ...space, ssh: { ...ssh, identity: 'b'.repeat(64) } }]
    await nextTick()
    expect(panel.allTabs.value).toEqual([])
    const directory = space.primaryDirectory!
    for (const changed of [{ ...space, revokedAt: space.updatedAt }, { ...space, primaryDirectory: { ...directory, revision: 2 } }, { ...space, primaryDirectory: { ...directory, revokedAt: space.updatedAt } }]) {
      const restarted = createTaskPanel({ spaces: shallowRef([changed]) })
      restarted.restoreSnapshot(snapshot)
      expect(restarted.allTabs.value).toEqual([])
    }
    const restarted = createTaskPanel({ spaces: shallowRef([space]) })
    restarted.restoreSnapshot(snapshot)
    restarted.updateTreeView({ ...original, target: { ...original.target, revision: 2 } }, { ...state, treeWidth: 850 })
    expect(restarted.activeTab.value).toMatchObject({ treeView: state })
    restarted.closeTab(original.id)
    restarted.updateTreeView(original, state)
    expect(restarted.allTabs.value).toEqual([])
  })

  it('refuses stale directory revisions instead of opening another binding', () => {
    const space = fileSpace()
    const panel = createTaskPanel({ spaces: shallowRef([space]), activeSpace: shallowRef(space) })
    expect(() => panel.locateFile({ spaceId: space.id, directoryId: space.primaryDirectory!.id, revision: space.primaryDirectory!.revision + 1, path: 'src' }, 'directory')).toThrow('FILE_DIRECTORY_UNAVAILABLE')
    expect(panel.allTabs.value).toEqual([])
  })

  it('opens and locates files in additional roots without a primary, and drops only revoked file tabs', async () => {
    const base = fileSpace()
    const additional = { ...base.primaryDirectory!, id: 'extra', root: '/extra', canonicalRoot: '/extra' }
    const space: LocalSpace = { ...base, additionalDirectories: [additional] }
    const spaces = shallowRef<readonly LocalSpace[]>([space])
    const activeSpace = shallowRef<LocalSpace | null>(space)
    const panel = createTaskPanel({ spaces, activeSpace })
    panel.openFiles(space.id)
    const primaryTab = panel.activeTab.value!
    panel.openFiles(space.id, additional.id)
    expect(panel.activeTab.value).toMatchObject({ kind: 'files', rootName: 'extra', target: { directoryId: 'extra', path: '' } })
    panel.locateFile({ spaceId: space.id, directoryId: additional.id, revision: additional.revision, path: 'note.txt' }, 'file')
    expect(panel.activeTab.value).toMatchObject({ target: { directoryId: 'extra', path: 'note.txt' } })
    spaces.value = [base]
    activeSpace.value = base
    await nextTick()
    expect(panel.allTabs.value).toEqual([primaryTab])
    const extraOnly = { ...space, primaryDirectory: null }
    spaces.value = [extraOnly]
    activeSpace.value = extraOnly
    await nextTick()
    expect(panel.fileEntry.value).toEqual({ kind: 'directory', spaceId: space.id })
    panel.locateFile({ spaceId: space.id, directoryId: additional.id, revision: additional.revision, path: 'note.txt' }, 'file')
    expect(panel.activeTab.value).toMatchObject({ target: { directoryId: 'extra', path: 'note.txt' } })
  })

  it('discards only context tabs owned by the closed new-task pane', async () => {
    const activeDraftId = shallowRef('first')
    const panel = createTaskPanel({ activeDraftId })
    panel.addBrowser()
    const first = panel.activeTab.value!
    activeDraftId.value = 'second'
    await nextTick()
    panel.addBrowser()
    const second = panel.activeTab.value!
    expect(panel.discardDraft('first')).toEqual([first])
    expect(panel.allTabs.value).toEqual([second])
    expect(panel.activeTab.value?.id).toBe(second.id)
  })

  it('keeps browser identity when a closed new-task pane releases independent context', () => {
    const activeDraftId = shallowRef('first')
    const mode = shallowRef<'task' | 'independent'>('task')
    const panel = createTaskPanel({ activeDraftId, mode })
    panel.addBrowser()
    const first = panel.activeTab.value!
    mode.value = 'independent'
    expect(panel.discardDraft('first')).toEqual([])
    expect(panel.allTabs.value).toEqual([{ ...first, scope: 'independent' }])
    expect(panel.activeTab.value?.id).toBe(first.id)
  })

  it('offers only authorized directories and hides the linked file entry without a current directory', async () => {
    const space = fileSpace()
    const unbound = { ...space, id: 'unbound', primaryDirectory: null }
    const revoked = { ...space, id: 'revoked', revokedAt: '2026-09-17T00:00:00.000Z' }
    const spaces = shallowRef<readonly LocalSpace[]>([space, unbound, revoked])
    const activeSpace = shallowRef<LocalSpace | null>(null)
    const mode = shallowRef<'task' | 'independent'>('task')
    const panel = createTaskPanel({ spaces, activeSpace, mode })
    expect(panel.fileEntry.value).toBeNull()
    activeSpace.value = unbound
    expect(panel.fileEntry.value).toBeNull()
    activeSpace.value = space
    expect(panel.fileEntry.value).toEqual({ kind: 'directory', spaceId: space.id })
    mode.value = 'independent'
    expect(panel.fileEntry.value).toEqual({ kind: 'space-picker' })
    expect(panel.fileSpaces.value.map(space => space.id)).toEqual([space.id])
    panel.openFiles(unbound.id)
    panel.openFiles(revoked.id)
    expect(panel.tabs.value).toEqual([])
    spaces.value = [{ ...space, primaryDirectory: { ...space.primaryDirectory!, revokedAt: '2026-09-17T00:00:00.000Z' } }]
    await nextTick()
    expect(panel.fileSpaces.value).toEqual([])
    mode.value = 'task'
    expect(panel.fileEntry.value).toBeNull()
  })

  it('retains an execution detail and change snapshot in their original task when the active task or branch changes', async () => {
    const conversation = shallowRef<string | null>('other-task')
    const branch = shallowRef<string | null>('other-branch')
    const panel = createTaskPanel({ activeConversationId: conversation, activeBranchId: branch })
    const source = { conversationId: 'execution-task', runId: 'child' }
    panel.openView('child-detail', 'Researcher', source)
    panel.openChanges({ ...changeSet('child-changes', 'execution-task', 1), runId: 'child' }, source, 'execution-branch')
    expect(panel.allTabs.value).toEqual([
      expect.objectContaining({ id: 'child-detail', scope: 'task:execution-task', source }),
      expect.objectContaining({ id: 'change-set:child-changes', scope: 'task:execution-task', source, branchId: 'execution-branch', changeSet: expect.objectContaining({ changeSetId: 'child-changes', runId: 'child' }) }),
    ])
    conversation.value = 'execution-task'
    branch.value = 'new-branch'
    await nextTick()
    expect(panel.allTabs.value[1]).toMatchObject({ source, branchId: 'execution-branch', changeSet: { changeSetId: 'child-changes' } })
  })

  it('isolates manual tabs and restores each task selection without changing panel visibility', async () => {
    const activeConversationId = shallowRef<string | null>(null)
    const panel = createTaskPanel({ activeConversationId })
    panel.toggle()
    expect(panel.isOpen.value).toBe(true)
    expect(panel.canAddChanges.value).toBe(false)
    panel.openChanges()
    expect(panel.tabs.value).toEqual([])
    panel.addBrowser()
    const first = panel.activeTab.value!
    expect(first).toMatchObject({ kind: 'browser', conversationId: null })
    panel.addBrowser()
    const second = panel.activeTab.value!
    expect(second.id).not.toBe(first.id)

    activeConversationId.value = 'conversation-2'
    await nextTick()
    expect(panel.tabs.value).toEqual([])
    expect(panel.activeTab.value).toBeNull()
    expect(panel.isOpen.value).toBe(true)
    expect(panel.canAddChanges.value).toBe(true)
    panel.addBrowser()
    const taskBrowser = panel.activeTab.value!
    activeConversationId.value = null
    expect(panel.tabs.value).toEqual([first, second])
    expect(panel.activeTab.value).toEqual(second)
    panel.selectTab(first.id)
    activeConversationId.value = 'conversation-2'
    expect(panel.tabs.value).toEqual([taskBrowser])
    expect(panel.activeTab.value).toEqual(taskBrowser)
    panel.toggle()
    activeConversationId.value = null
    await nextTick()
    expect(panel.isOpen.value).toBe(false)
    panel.toggle()
    expect(panel.activeTab.value).toEqual(first)
  })

  it('retains a file tab in its source space and removes it when the binding changes', async () => {
    const space = fileSpace()
    const spaces = shallowRef<readonly LocalSpace[]>([space])
    const activeSpace = shallowRef<LocalSpace | null>(space)
    const activeConversationId = shallowRef<string | null>(null)
    const panel = createTaskPanel({ spaces, activeSpace, activeConversationId })
    panel.openFiles('space')
    const fileTab = panel.activeTab.value!
    panel.selectFile(fileTab.id, 'README.md')
    expect(panel.activeTab.value).toMatchObject({ kind: 'files', target: { spaceId: space.id, revision: 1, path: 'README.md' } })
    activeSpace.value = null
    activeConversationId.value = 'unbound-conversation'
    await nextTick()
    expect(panel.activeTab.value).toBeNull()
    expect(panel.tabs.value).toEqual([])
    panel.addBrowser()
    const browserTab = panel.activeTab.value
    spaces.value = [{ ...space, primaryDirectory: { ...space.primaryDirectory!, revision: 2 } }]
    await nextTick()
    expect(panel.tabs.value).toEqual([browserTab])
    expect(panel.isOpen.value).toBe(true)
    spaces.value = [space]
    await nextTick()
    expect(panel.tabs.value).toEqual([browserTab])
    activeConversationId.value = null
    expect(panel.tabs.value).toEqual([])
  })

  it('reuses file tabs only within their task while preserving each task selection', () => {
    const space = fileSpace()
    const activeConversationId = shallowRef<string | null>('first')
    const panel = createTaskPanel({ activeConversationId, activeSpace: shallowRef(space), spaces: shallowRef([space]) })
    const locate = (path: string) => panel.locateFile({ spaceId: space.id, directoryId: space.primaryDirectory!.id, revision: space.primaryDirectory!.revision, path }, 'file')
    locate('README.md')
    const first = panel.activeTab.value!
    panel.addBrowser()
    locate('README.md')
    expect(panel.activeTab.value?.id).toBe(first.id)
    expect(panel.tabs.value).toHaveLength(2)
    activeConversationId.value = 'second'
    expect(panel.tabs.value).toEqual([])
    locate('other.txt')
    const second = panel.activeTab.value!
    expect(second.id).not.toBe(first.id)
    locate('hello1.md')
    expect(panel.activeTab.value).toMatchObject({ id: second.id, target: { path: 'hello1.md' } })
    expect(panel.tabs.value).toHaveLength(1)
    activeConversationId.value = 'first'
    expect(panel.activeTab.value).toEqual(first)
    expect(panel.activeTab.value).toMatchObject({ target: { path: 'README.md' } })
    activeConversationId.value = 'second'
    expect(panel.activeTab.value).toMatchObject({ id: second.id, target: { path: 'hello1.md' } })
  })

  it('isolates draft resources and carries them into the task created from that draft', () => {
    const activeConversationId = shallowRef<string | null>(null)
    const activeDraftId = shallowRef('first-draft')
    const panel = createTaskPanel({ activeConversationId, activeDraftId })
    panel.addBrowser()
    const firstId = panel.activeTab.value!.id
    panel.addBrowser()
    panel.selectTab(firstId)
    activeDraftId.value = 'second-draft'
    expect(panel.tabs.value).toEqual([])
    panel.addBrowser()
    const secondId = panel.activeTab.value!.id
    activeDraftId.value = 'first-draft'
    expect(panel.activeTab.value?.id).toBe(firstId)
    panel.adoptDraft('first-draft', 'created-task')
    activeConversationId.value = 'created-task'
    expect(panel.tabs.value).toHaveLength(2)
    expect(panel.activeTab.value).toMatchObject({ id: firstId, scope: 'task:created-task', conversationId: null })
    activeDraftId.value = 'second-draft'
    activeConversationId.value = null
    expect(panel.activeTab.value?.id).toBe(secondId)
  })

  it('opens conversation resources only after an explicit user action', async () => {
    const activeConversationId = shallowRef<string | null>('conversation-1')
    const runOutputs = shallowRef<ReadonlyArray<LocalRunOutput>>([
      output('run-1', [
        artifact('artifact-1', 'conversation-1', 'first.png'),
        artifact('artifact-2', 'conversation-1', 'second.png'),
      ]),
    ])
    const panel = createTaskPanel({ activeConversationId, runOutputs })

    await nextTick()
    expect(panel.tabs.value).toEqual([])
    expect(panel.activeTab.value).toBeNull()

    panel.toggle()
    expect(panel.isOpen.value).toBe(true)
    expect(panel.tabs.value).toEqual([])
    expect(panel.activeTab.value).toBeNull()

    panel.openArtifact('artifact-2')
    expect(panel.tabs.value.map(tab => 'label' in tab ? tab.label : 'Browser'))
      .toEqual(['second.png'])
    expect(panel.activeTab.value).toMatchObject({ label: 'second.png' })

    runOutputs.value = [
      ...runOutputs.value,
      output('run-1-later', [artifact('artifact-later', 'conversation-1', 'later.png')]),
    ]
    await nextTick()
    expect(panel.tabs.value.map(tab => 'label' in tab ? tab.label : 'Browser'))
      .toEqual(['second.png'])

    panel.openArtifact('artifact-1')
    expect(panel.tabs.value.map(tab => 'label' in tab ? tab.label : 'Browser')).toEqual([
      'second.png',
      'first.png',
    ])
    expect(panel.activeTab.value).toMatchObject({ label: 'first.png' })

    panel.closeTab('artifact:artifact-1')
    expect(panel.tabs.value.map(tab => 'label' in tab ? tab.label : 'Browser'))
      .toEqual(['second.png'])
    expect(panel.activeTab.value).toMatchObject({ label: 'second.png' })
  })

  it('defaults artifacts to preview and keeps each tab mode until it is closed', async () => {
    const activeConversationId = shallowRef<string | null>('conversation-1')
    const runOutputs = shallowRef<readonly LocalRunOutput[]>([output('run-1', [
      { ...artifact('first', 'conversation-1', 'first.md'), mimeType: 'text/markdown' },
      { ...artifact('second', 'conversation-1', 'second.markdown'), mimeType: 'text/markdown' },
    ])])
    const panel = createTaskPanel({ activeConversationId, runOutputs })
    panel.openArtifact('first')
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'preview' })
    panel.setArtifactViewMode('artifact:first', 'source')
    panel.openArtifact('second')
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'preview' })
    panel.selectTab('artifact:first')
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'source' })
    panel.toggle()
    panel.toggle()
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'source' })

    runOutputs.value = runOutputs.value.map(item => ({
      ...item,
      artifacts: item.artifacts.map(file => ({ ...file, updatedAt: '2026-09-15T00:00:00.000Z' })),
    }))
    panel.openArtifact('first')
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'source', artifact: { updatedAt: '2026-09-15T00:00:00.000Z' } })
    activeConversationId.value = 'conversation-2'
    await nextTick()
    expect(panel.tabs.value).toEqual([])
    activeConversationId.value = 'conversation-1'
    await nextTick()
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'source' })
    panel.closeTab('artifact:first')
    panel.openArtifact('first')
    expect(panel.activeTab.value).toMatchObject({ viewMode: 'preview' })
  })

  it('opens a run change set in the current conversation context', async () => {
    const activeConversationId = shallowRef<string | null>('conversation-1')
    const changeSets = shallowRef<ReadonlyArray<LocalChangeSetSummary>>([
      changeSet('changes-1', 'conversation-1', 2),
      changeSet('changes-2', 'conversation-2', 1),
    ])
    const panel = createTaskPanel({ activeConversationId, changeSets })

    await nextTick()
    panel.openChanges('changes-2')
    expect(panel.isOpen.value).toBe(false)
    expect(panel.tabs.value).toEqual([])

    panel.openChanges('changes-1')
    expect(panel.isOpen.value).toBe(true)
    expect(panel.activeTab.value).toMatchObject({
      changeSet: { changeSetId: 'changes-1', fileCount: 2 },
      id: 'changes:conversation-1',
      kind: 'changes',
    })

    panel.openChanges()
    expect(panel.tabs.value).toHaveLength(1)
    expect(panel.activeTab.value).toMatchObject({ changeSet: null })
    panel.openChanges('changes-1')
    expect(panel.tabs.value).toHaveLength(1)

    activeConversationId.value = 'conversation-2'
    await nextTick()
    expect(panel.isOpen.value).toBe(true)
    expect(panel.tabs.value).toEqual([])
  })
})

function fileSpace(): LocalSpace {
  const now = '2026-09-10T00:00:00.000Z'
  return {
    id: 'space',
    name: 'Files',
    icon: 'folder',
    iconColor: 'default',
    memoryScope: 'space_only',
    activeRunCount: 0,
    additionalDirectories: [],
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    primaryDirectory: {
      id: 'directory',
      spaceId: 'space',
      root: '/workspace',
      canonicalRoot: '/workspace',
      revision: 1,
      accessGrantedAt: now,
      resourcesTrustedAt: now,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    },
  }
}

function changeSet(
  changeSetId: string,
  conversationId: string,
  fileCount: number,
): LocalChangeSetSummary {
  return {
    changeSetId,
    conversationId,
    coverage: 'complete',
    fileCount,
    runId: `run-${changeSetId}`,
    status: 'completed',
    updatedAt: '2026-08-27T00:00:00.000Z',
  }
}

function output(runId: string, artifacts: ReadonlyArray<LocalArtifact>): LocalRunOutput {
  return {
    artifacts,
    createdAt: '2026-08-27T00:00:00.000Z',
    runId,
    sourceToolCallId: `tool-${runId}`,
  }
}

function artifact(
  artifactId: string,
  conversationId: string,
  path: string,
  kind: LocalArtifact['kind'] = 'file',
): LocalArtifact {
  const name = path.split('/').at(-1)!
  return {
    artifactId,
    conversationId,
    createdAt: '2026-08-27T00:00:00.000Z',
    kind,
    mimeType: kind === 'directory' ? 'inode/directory' : 'image/png',
    name,
    path: `/workspace/${path}`,
    previewUrl: null,
    runId: `run-${artifactId}`,
    sizeBytes: kind === 'directory' ? 0 : 1,
    sourceArtifactId: null,
    sourceToolCallId: `tool-${artifactId}`,
    updatedAt: '2026-08-27T00:00:00.000Z',
  }
}
