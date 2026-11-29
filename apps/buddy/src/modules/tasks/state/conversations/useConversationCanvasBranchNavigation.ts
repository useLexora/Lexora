import type { LocalConversationBranch } from '@buddy-shared/conversation/conversationApi'
import type { LocalConversationTree, LocalConversationTreeNode } from '@buddy-shared/conversation/conversationTree'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

interface ValueRef<T> {
  readonly value: T
}

interface BranchNavigationRequest {
  branchId: string
  conversationId: string
  node: LocalConversationTreeNode
  sequence: number
}

export interface UseConversationCanvasBranchNavigationOptions {
  active: ValueRef<boolean>
  activeBranchId: ValueRef<string | null>
  activeConversationId: ValueRef<string | null>
  branches: ValueRef<ReadonlyArray<LocalConversationBranch>>
  tree: ValueRef<LocalConversationTree | null>
  activateBranch: (branchId: string, canvasNodeId: string) => Promise<boolean>
}

export function useConversationCanvasBranchNavigation(options: UseConversationCanvasBranchNavigationOptions) {
  const status = shallowRef<{ branchId: string, nodeId: string, state: 'pending' | 'failed' } | null>(null)
  const selectedNode = shallowRef<{ conversationId: string, node: LocalConversationTreeNode } | null>(null)
  const activating = shallowRef(false)
  const activatingConversationId = shallowRef<string | null>(null)
  const isSwitching = computed(() => status.value?.state === 'pending'
    || (activating.value && activatingConversationId.value === options.activeConversationId.value))
  const blocksSend = computed(() => {
    const selected = selectedNode.value
    if (isSwitching.value)
      return true
    return Boolean(selected
      && selected.conversationId === options.activeConversationId.value
      && !isConversationNodeOnBranch(selected.node, options.activeBranchId.value, options.branches.value, options.tree.value))
  })
  let sequence = 0
  let queued: BranchNavigationRequest | null = null
  let runner: Promise<void> | null = null
  let disposed = false

  onScopeDispose(() => {
    disposed = true
    sequence++
    queued = null
  })
  watch(options.activeConversationId, () => clear(), { flush: 'sync' })

  function select(node: LocalConversationTreeNode) {
    const conversationId = options.activeConversationId.value
    const activeBranchId = options.activeBranchId.value
    if (!conversationId) {
      clear()
      return
    }
    selectedNode.value = { conversationId, node }
    const branchId = activeBranchId && isConversationNodeOnBranch(node, activeBranchId, options.branches.value, options.tree.value)
      ? activeBranchId
      : node.branchId
    const request: BranchNavigationRequest = { branchId, conversationId, node, sequence: ++sequence }
    queued = request
    if (runner) {
      status.value = { branchId, nodeId: node.id, state: 'pending' }
      return
    }
    if (branchId === activeBranchId) {
      status.value = null
      queued = null
      return
    }
    status.value = { branchId, nodeId: node.id, state: 'pending' }
    drain()
  }

  function retry() {
    const current = status.value
    const selected = selectedNode.value
    if (current?.state !== 'failed' || !selected || selected.node.id !== current.nodeId)
      return
    select(selected.node)
  }

  function clear() {
    sequence++
    queued = null
    status.value = null
    selectedNode.value = null
  }

  function drain() {
    if (runner || disposed)
      return
    const task = Promise.resolve().then(async () => {
      activating.value = true
      try {
        while (queued) {
          const request = queued
          queued = null
          if (disposed)
            break
          if (request.conversationId !== options.activeConversationId.value)
            continue
          if (request.branchId === options.activeBranchId.value) {
            if (request.sequence === sequence)
              status.value = null
            continue
          }
          if (!options.branches.value.some(branch => branch.id === request.branchId)) {
            if (request.sequence === sequence)
              status.value = { branchId: request.branchId, nodeId: request.node.id, state: 'failed' }
            continue
          }

          activatingConversationId.value = request.conversationId
          const activated = await options.activateBranch(request.branchId, request.node.id).catch(() => false)
          if (disposed || request.sequence !== sequence || request.conversationId !== options.activeConversationId.value)
            continue
          if (queued)
            continue
          const switched = options.activeBranchId.value === request.branchId
          const departed = !options.active.value
          status.value = activated && (switched || departed)
            ? null
            : { branchId: request.branchId, nodeId: request.node.id, state: 'failed' }
        }
      }
      finally {
        activating.value = false
        activatingConversationId.value = null
        runner = null
        if (queued && !disposed)
          drain()
      }
    })
    runner = task
  }

  return { blocksSend, clear, isSwitching, retry, select, status }
}

export function isConversationNodeOnBranch(
  node: LocalConversationTreeNode,
  branchId: string | null,
  branches: ReadonlyArray<LocalConversationBranch>,
  tree: LocalConversationTree | null,
): boolean {
  if (!branchId)
    return false
  if (node.branchId === branchId)
    return true
  const currentNode = tree?.nodes.find(item => item.id === node.id)
  if (tree?.activeBranchId === branchId)
    return currentNode?.active ?? false

  const branchesById = new Map(branches.map(branch => [branch.id, branch]))
  const nodesById = new Map((tree?.nodes ?? []).map(item => [item.id, item]))
  const visited = new Set<string>()
  let branch = branchesById.get(branchId)
  while (branch?.parentBranchId && !visited.has(branch.id)) {
    visited.add(branch.id)
    const parentBranchId = branch.parentBranchId
    if (node.branchId === parentBranchId) {
      const forkedFromMessageId = branch.forkedFromMessageId
      const forkNode = tree?.nodes.find(item => item.messageId === forkedFromMessageId)
      return Boolean(forkNode && isNodeAncestorOrSelf(node.id, forkNode.id, nodesById))
    }
    branch = branchesById.get(parentBranchId)
  }
  return false
}

function isNodeAncestorOrSelf(
  ancestorId: string,
  nodeId: string,
  nodesById: ReadonlyMap<string, LocalConversationTreeNode>,
): boolean {
  const visited = new Set<string>()
  let current: LocalConversationTreeNode | undefined = nodesById.get(nodeId)
  while (current && !visited.has(current.id)) {
    if (current.id === ancestorId)
      return true
    visited.add(current.id)
    current = current.parentId ? nodesById.get(current.parentId) : undefined
  }
  return false
}
