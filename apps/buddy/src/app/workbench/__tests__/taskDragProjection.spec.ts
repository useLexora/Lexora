// @vitest-environment jsdom
import type { TaskTranscriptProjection } from '@/modules/tasks/widgets/transcript/taskTranscriptProjection'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { registerTaskTranscript } from '@/modules/tasks/widgets/transcript/taskTranscriptProjection'
import { registerTaskProjectionRenderer } from '@/modules/tasks/widgets/workspace/registerTaskProjectionRenderer'
import { mountTaskDragProjection } from '@/platform/desktop/taskDragProjection'

const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(420)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(204)
  cleanups.push(registerTaskProjectionRenderer({
    isDark: shallowRef(false),
    userName: shallowRef(''),
    appSidebarCollapsed: shallowRef(false),
    language: shallowRef('zh-CN'),
    chat: shallowRef(DEFAULT_DESKTOP_CHAT_PREFERENCES),
  }, new Map(), shallowRef({})))
})
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function source(doc: Document = document) {
  const view = doc.body.appendChild(doc.createElement('section'))
  view.className = 'workbench__view'
  Object.assign(view.dataset, { viewId: 'v', resourceId: 'task', resourceBranchId: 'branch' })
  const input = view.appendChild(doc.createElement('textarea'))
  input.value = 'unsent draft'
  const snapshot: TaskTranscriptProjection = {
    anchor: null,
    buddies: new Map([['run', 'actor']]),
    list: {
      activeBranchId: 'branch',
      conversationId: 'task',
      language: 'zh-CN',
      branchNavigators: new Map(),
      outlineItems: [],
      outlineLoading: false,
      outlinePosition: 'top-right',
      displayRows: [
        { kind: 'message', key: 'user', turnOutputs: null, message: { id: 'user', role: 'user', runId: null, attachments: [], conversationId: 'task', branchId: 'branch', createdAt: '2026-01-10T10:00:00Z', content: { text: '任务问题' } } },
        { kind: 'message', key: 'assistant', turnOutputs: null, message: { id: 'assistant', role: 'assistant', runId: 'run', attachments: [], conversationId: 'task', branchId: 'branch', createdAt: '2026-01-10T10:01:00Z', content: { text: '任务回复' } } },
      ],
    },
  }
  cleanups.push(registerTaskTranscript(view, () => snapshot))
  return { view, input, snapshot }
}

it('synchronously renders a mounted branch from another document using the editor, avatar, message and window components without its draft', () => {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const { view, input } = source(frame.contentDocument!)
  const host = document.body.appendChild(document.createElement('div'))
  const row = document.body.appendChild(document.createElement('button'))
  row.dataset.taskId = 'task'
  row.focus()
  view.scrollTop = 53
  const dispose = mountTaskDragProjection(host, row, '任务标题', () => view)
  cleanups.push(dispose)
  expect(host.querySelector('.desktop-task-editor .desktop-chat-workspace-header strong')?.textContent).toBe('任务标题')
  expect(host.querySelector('.desktop-chat-page .buddy-chat-user-bubble')?.textContent).toContain('任务问题')
  expect(host.querySelector('[data-message-id="assistant"] .buddy-chat-agent-identity[data-buddy-id="actor"] img')).not.toBeNull()
  expect(host.querySelector('textarea, [contenteditable], [role="dialog"], .desktop-chat-page__composer-dock')).toBeNull()
  expect(input.value).toBe('unsent draft')
  expect(view.scrollTop).toBe(53)
  expect(document.activeElement).toBe(row)
  dispose()
  expect(host.childElementCount).toBe(0)
})

it('tracks already-mounted message updates and freezes the last matching frame on a branch change', async () => {
  const { view, snapshot } = source()
  const list = shallowRef(snapshot.list)
  snapshot.current = () => ({ list: list.value, buddies: snapshot.buddies })
  const host = document.body.appendChild(document.createElement('div'))
  cleanups.push(mountTaskDragProjection(host, view, '任务'))
  function update(branch: string, text: string) {
    list.value = { ...snapshot.list, activeBranchId: branch, displayRows: snapshot.list.displayRows.map(row => row.kind === 'message'
      ? { ...row, message: { ...row.message, content: { text } } }
      : row) }
  }
  update('branch', '更新后的同分支正文')
  await nextTick()
  expect(host.querySelector('.buddy-chat-user-bubble')?.textContent).toContain('更新后的同分支正文')
  update('other', '其他分支')
  await nextTick()
  expect(host.querySelector('.buddy-chat-user-bubble')?.textContent).toContain('更新后的同分支正文')
})

it('leaves the body empty for an unopened task or a view that no longer represents the dragged branch', () => {
  const { view } = source()
  const host = document.body.appendChild(document.createElement('div'))
  const handle = document.createElement('button')
  for (const task of ['unopened', 'task']) {
    handle.dataset.taskId = task
    view.dataset.resourceBranchId = task === 'task' ? 'other-branch' : 'branch'
    const dispose = mountTaskDragProjection(host, handle, task, () => view)
    expect(host.querySelector('.desktop-chat-page__content')?.textContent).toBe('')
    expect(host.querySelector('.desktop-chat-workspace-header strong')?.textContent).toBe(task)
    dispose()
  }
})
