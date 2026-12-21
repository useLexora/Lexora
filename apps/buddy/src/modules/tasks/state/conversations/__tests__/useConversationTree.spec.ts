import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalConversationTree } from '@buddy-shared/conversation/conversationTree'
import type { LocalRunEvent } from '@buddy-shared/runs/runApi'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { event, run } from '../../../model/runs/__tests__/chatTimelineReconcile.fixtures'
import { useConversationTree } from '../useConversationTree'

function snapshot(conversationId: string, branchId = 'default', status?: 'running' | 'completed'): LocalConversationTree {
  return {
    conversationId,
    activeBranchId: branchId,
    headId: null,
    nodes: status
      ? [{
          id: 'answer:peer',
          parentId: null,
          branchId: 'side',
          kind: 'answer',
          messageId: null,
          runId: 'peer',
          text: status === 'completed' ? 'done' : '',
          active: false,
          attachments: [],
          attachmentCount: 0,
          artifacts: [],
          artifactCount: 0,
          quotes: [],
          quoteCount: 0,
          metadata: null,
          status,
          toolCount: 0,
          attempts: [{ runId: 'peer', status }],
        }]
      : [],
  }
}

function fixture() {
  const listeners = new Set<(event: LocalRunEvent) => void>()
  const branchId = shallowRef<string | null>('main')
  const scope = effectScope()
  const getTree = vi.fn<LocalChatApi['conversations']['getTree']>().mockImplementation(async (conversation, branch) => snapshot(conversation, branch))
  const getRun = vi.fn<LocalChatApi['runs']['get']>().mockImplementation(async id => ({ ...run(id), conversationId: id === 'foreign' ? 'unrelated' : 'task', branchId: 'side' }))
  const tree = scope.run(() => useConversationTree({
    api: { getTree },
    getRun,
    branchId,
    conversationId: shallowRef('task'),
    ready: shallowRef(true),
    language: shallowRef('zh-CN'),
    onRunEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }))!
  const emit = (runId: string, type: string) => Promise.all([...listeners].map(listener => listener(event(runId, 1, { type }))))
  return { scope, branchId, getTree, getRun, tree, emit }
}

describe('local conversation canvas projection', () => {
  it('updates sibling run nodes on lifecycle events but not on stream deltas, unrelated tasks, or hidden canvases', async () => {
    const f = fixture()
    try {
      f.tree.setVisible(true)
      await vi.waitFor(() => expect(f.tree.data.value?.activeBranchId).toBe('main'))
      expect(f.tree.data.value?.nodes).toEqual([])
      f.getTree.mockResolvedValue(snapshot('task', 'main', 'running'))
      await f.emit('peer', 'run.started')
      expect(f.tree.data.value?.nodes[0]).toMatchObject({ branchId: 'side', active: false, status: 'running' })
      for (const type of ['message.delta', 'message.block.delta', 'run.progress', 'tool.updated'])
        await f.emit('peer', type)
      expect(f.getRun.mock.calls).toEqual([['peer']])
      await f.emit('foreign', 'run.started')
      expect(f.getTree.mock.calls).toEqual([['task', 'main'], ['task', 'main']])
      f.getTree.mockResolvedValue(snapshot('task', 'main', 'completed'))
      await f.emit('peer', 'run.completed')
      expect(f.tree.data.value?.nodes[0]).toMatchObject({ branchId: 'side', active: false, status: 'completed', text: 'done' })
      f.tree.setVisible(false)
      await f.emit('peer', 'run.started')
      expect(f.getTree).toHaveBeenCalledTimes(3)
      expect(f.getRun.mock.calls).toEqual([['peer'], ['foreign']])
    }
    finally { f.scope.stop() }
  })

  it('invalidates both tree reads and pending event lookups when switching branch or hiding the canvas', async () => {
    const f = fixture()
    try {
      const stale = deferred<LocalConversationTree>()
      const lateRun = deferred<Awaited<ReturnType<typeof f.getRun>>>()
      f.getTree.mockReturnValueOnce(stale.promise)
      f.getRun.mockReturnValueOnce(lateRun.promise)
      f.tree.setVisible(true)
      await nextTick()
      const resolving = f.emit('peer', 'run.started')
      f.branchId.value = 'side'
      await vi.waitFor(() => expect(f.tree.data.value?.activeBranchId).toBe('side'))
      stale.resolve(snapshot('task', 'main'))
      lateRun.resolve({ ...run('peer'), conversationId: 'task' })
      await resolving
      expect(f.tree.data.value?.activeBranchId).toBe('side')
      expect(f.getTree.mock.calls).toEqual([['task', 'main'], ['task', 'side']])

      const hidden = deferred<LocalConversationTree>()
      f.getTree.mockReturnValueOnce(hidden.promise)
      const refreshing = f.tree.refresh()
      f.tree.setVisible(false)
      hidden.reject(new Error('late failure'))
      await refreshing
      expect(f.tree.error.value).toBeNull()
      expect(f.tree.loading.value).toBe(false)
    }
    finally { f.scope.stop() }
  })
})
