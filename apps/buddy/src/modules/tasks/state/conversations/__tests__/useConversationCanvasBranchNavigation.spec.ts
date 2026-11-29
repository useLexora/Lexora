import type { LocalConversationBranch } from '@buddy-shared/conversation/conversationApi'
import type { LocalConversationTreeNode } from '@buddy-shared/conversation/conversationTree'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { isConversationNodeOnBranch, useConversationCanvasBranchNavigation } from '../useConversationCanvasBranchNavigation'

const scopes: ReturnType<typeof effectScope>[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.stop()))

describe('conversation canvas branch navigation', () => {
  it('keeps a shared ancestor on the current branch and activates a clicked alternate with its node id', async () => {
    const fixture = mount()
    fixture.navigation.select(fixture.nodes.ancestor)
    expect(fixture.activate).not.toHaveBeenCalled()
    expect(fixture.navigation.blocksSend.value).toBe(false)
    expect(fixture.navigation.status.value).toBeNull()

    fixture.navigation.select(fixture.nodes.alternate)
    expect(fixture.navigation.isSwitching.value).toBe(true)
    expect(fixture.navigation.blocksSend.value).toBe(true)
    expect(fixture.activate).toHaveBeenCalledWith('alternate', 'answer:alternate')
    fixture.active.value = false
    fixture.pending.resolve(true)
    await vi.waitUntil(() => fixture.navigation.status.value === null)
    expect(fixture.branchId.value).toBe('followup')
  })

  it('does not switch a shared ancestor when the loaded tree still describes another branch', () => {
    const fixture = mount()
    fixture.treeActiveBranchId.value = 'main'
    fixture.navigation.select(fixture.nodes.ancestor)
    expect(fixture.activate).not.toHaveBeenCalled()
    expect(fixture.navigation.blocksSend.value).toBe(false)
  })

  it('blocks sending after a failed switch until retry succeeds on this workspace', async () => {
    const fixture = mount()
    fixture.navigation.select(fixture.nodes.alternate)
    fixture.pending.resolve(false)
    await vi.waitUntil(() => fixture.navigation.status.value?.state === 'failed')
    expect(fixture.navigation.blocksSend.value).toBe(true)

    const retry = deferred<boolean>()
    fixture.activate.mockImplementation(() => retry.promise)
    fixture.navigation.retry()
    expect(fixture.navigation.status.value?.state).toBe('pending')
    fixture.branchId.value = 'alternate'
    retry.resolve(true)
    await vi.waitUntil(() => fixture.navigation.status.value === null)
    expect(fixture.navigation.blocksSend.value).toBe(false)
  })
})

describe('isConversationNodeOnBranch', () => {
  it('treats an active ancestor as the viewed branch and rejects an inactive sibling', () => {
    const { nodes, branches, tree } = treeFor('followup')
    expect(isConversationNodeOnBranch(nodes.ancestor, 'followup', branches, tree)).toBe(true)
    expect(isConversationNodeOnBranch(nodes.alternate, 'followup', branches, tree)).toBe(false)
  })
})

function mount() {
  const scope = effectScope()
  scopes.push(scope)
  return scope.run(() => {
    const built = treeFor('followup')
    const branchId = shallowRef('followup')
    const conversationId = shallowRef<string | null>('conversation')
    const active = shallowRef(true)
    const treeActiveBranchId = shallowRef('followup')
    const pending = deferred<boolean>()
    const activate = vi.fn((_branchId: string, _nodeId: string) => pending.promise)
    const navigation = useConversationCanvasBranchNavigation({
      active,
      activeBranchId: branchId,
      activeConversationId: conversationId,
      branches: shallowRef(built.branches),
      tree: shallowRef({ ...built.tree, get activeBranchId() { return treeActiveBranchId.value } }),
      activateBranch: activate,
    })
    return { activate, active, branchId, navigation, nodes: built.nodes, pending, treeActiveBranchId }
  })!
}

function treeFor(activeBranchId: string) {
  const ancestor = node({ id: 'answer:main', branchId: 'main', messageId: 'message-main', parentId: 'question:main', active: activeBranchId === 'followup' || activeBranchId === 'main' })
  const current = node({ id: 'answer:followup', branchId: 'followup', messageId: 'message-followup', parentId: ancestor.id, active: activeBranchId === 'followup' })
  const alternate = node({ id: 'answer:alternate', branchId: 'alternate', messageId: 'message-alternate', parentId: ancestor.id, active: false })
  const branches: LocalConversationBranch[] = [
    branch('main', null, null),
    branch('followup', 'main', ancestor.messageId),
    branch('alternate', 'main', ancestor.messageId),
  ]
  return {
    branches,
    nodes: { ancestor, current, alternate },
    tree: { conversationId: 'conversation', activeBranchId, headId: current.id, nodes: [ancestor, current, alternate] },
  }
}

function branch(id: string, parentBranchId: string | null, forkedFromMessageId: string | null): LocalConversationBranch {
  return { conversationId: 'conversation', createdAt: '2026-10-01T00:00:00.000Z', forkedFromMessageId, id, parentBranchId }
}

function node(partial: Pick<LocalConversationTreeNode, 'id' | 'branchId' | 'messageId' | 'parentId' | 'active'>): LocalConversationTreeNode {
  return {
    ...partial,
    kind: 'answer',
    runId: null,
    text: '',
    quotes: [],
    quoteCount: 0,
    attachments: [],
    attachmentCount: 0,
    artifacts: [],
    artifactCount: 0,
    metadata: null,
    status: 'completed',
    toolCount: 0,
    attempts: [],
  }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
