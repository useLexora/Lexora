import type { LocalConversationBranch, LocalConversationTimelineItem, LocalMessage } from '@buddy-shared/conversation/conversationApi'

import type { ChatAgentTurn } from './chatAgentTurn'
import type {
  ChatTranscriptProjection,
  ChatTranscriptRow,
  ChatTranscriptRowPatch,
} from './chatTranscriptProjection'

export interface ChatMessageBranchNavigator {
  activeBranchId: string
  branchIds: readonly string[]
  count: number
  index: number
  nextBranchId: string | null
  previousBranchId: string | null
}

type BranchMessage = Pick<LocalMessage, 'id' | 'branchId' | 'role'>
type BranchTurn = Pick<ChatAgentTurn, 'runId' | 'branchId' | 'triggeringMessageId' | 'status'>

interface BranchGroup {
  baseBranchId: string | null
  branchIds: string[]
  inputIds: Map<string, string>
  isReply: boolean
  forkedFromMessageId: string | null
}

interface CachedChatMessageBranchNavigators {
  activeBranchId: string
  timeline: readonly LocalConversationTimelineItem[]
  branches: ReadonlyArray<LocalConversationBranch>
  navigators: ReadonlyMap<string, ChatMessageBranchNavigator>
  rows: ReadonlyArray<ChatTranscriptRow>
}

export function createChatMessageBranchNavigatorProjector() {
  let cached: CachedChatMessageBranchNavigators | null = null

  return {
    project(
      projection: ChatTranscriptProjection,
      branches: ReadonlyArray<LocalConversationBranch>,
      activeBranchId: string,
      timeline: readonly LocalConversationTimelineItem[],
    ): ReadonlyMap<string, ChatMessageBranchNavigator> {
      const previous = cached
      if (
        previous
        && previous.branches === branches
        && previous.activeBranchId === activeBranchId
        && previous.timeline === timeline
        && (
          previous.rows === projection.rows
          || (
            projection.update.kind === 'patch'
            && projection.update.previousRows === previous.rows
            && projection.update.patches.every(patch => preservesBranchNavigation(previous.rows, patch))
          )
        )
      ) {
        cached = { ...previous, rows: projection.rows }
        return cached.navigators
      }

      const navigators = projectChatMessageBranchNavigators(
        projection.rows,
        branches,
        activeBranchId,
        timeline,
      )
      cached = {
        activeBranchId,
        timeline,
        branches,
        navigators,
        rows: projection.rows,
      }
      return navigators
    },
  }
}

export function projectChatMessageBranchNavigators(
  rows: ReadonlyArray<ChatTranscriptRow>,
  branches: ReadonlyArray<LocalConversationBranch>,
  activeBranchId: string,
  timeline: readonly LocalConversationTimelineItem[] = [],
): ReadonlyMap<string, ChatMessageBranchNavigator> {
  const messages = rows.flatMap(row => row.kind === 'message' ? [row.message] : [])
  const actionMessageIds = new Set(rows.flatMap(row => row.kind === 'message'
    && (row.message.role === 'user' || row.ownsResultActions || (row.message.role === 'assistant' && !row.message.runId))
    ? [row.message.id]
    : []))
  const actionTurns = rows.flatMap((row) => {
    if (row.kind === 'message')
      return row.turnResult ? [row.turnResult] : []
    if (row.kind === 'turn-result' || (row.kind === 'agent-turn' && row.ownsResultActions))
      return [row.turn]
    return []
  })
  const active = branches.find(branch => branch.id === activeBranchId)
  const fork = active?.navigation?.kind === 'empty' && active.forkedFromMessageId
    ? timeline.findLast(item => item.kind === 'message' && item.id === active.forkedFromMessageId)
    : null
  return projectMessageBranchNavigators(messages, actionTurns, actionMessageIds, branches, activeBranchId, fork?.kind === 'message' ? fork : null)
}

export function projectMessageBranchNavigators(
  messages: ReadonlyArray<BranchMessage>,
  actionTurns: ReadonlyArray<BranchTurn>,
  actionMessageIds: ReadonlySet<string>,
  branches: ReadonlyArray<LocalConversationBranch>,
  activeBranchId: string,
  inheritedFork: Pick<LocalMessage, 'id' | 'runId'> | null = null,
): ReadonlyMap<string, ChatMessageBranchNavigator> {
  const branchById = new Map(branches.map(branch => [branch.id, branch]))
  const activePath = collectActiveBranchPath(activeBranchId, branchById)
  if (!activePath.length)
    return new Map()

  const activePathIds = new Set(activePath.map(branch => branch.id))
  const navigators = new Map<string, ChatMessageBranchNavigator>()
  let inherited: ChatMessageBranchNavigator | undefined

  for (const group of collectBranchGroups(branches, messages)) {
    if (group.branchIds.length < 2)
      continue
    const activeGroupBranchId = resolveActiveGroupBranchId(group, activePath, activePathIds)
    if (!activeGroupBranchId)
      continue
    const targetId = resolveNavigatorTargetId(group, activeGroupBranchId, messages, actionTurns, actionMessageIds)
    const index = group.branchIds.indexOf(activeGroupBranchId)
    if (index < 0)
      continue
    const navigator = {
      activeBranchId: activeGroupBranchId,
      branchIds: group.branchIds,
      count: group.branchIds.length,
      index: index + 1,
      nextBranchId: group.branchIds[index + 1] ?? null,
      previousBranchId: group.branchIds[index - 1] ?? null,
    }
    if (targetId)
      navigators.set(targetId, navigator)
    else if (group.forkedFromMessageId === inheritedFork?.id && group.inputIds.has(activeGroupBranchId))
      inherited = navigator
  }

  if (inherited && inheritedFork) {
    const turn = actionTurns.find(turn => turn.runId === inheritedFork.runId)
    const anchor = [turn?.runId, inheritedFork.id, turn?.triggeringMessageId].find(id =>
      id && !navigators.has(id) && (id === turn?.runId || actionMessageIds.has(id)),
    )
    if (anchor)
      navigators.set(anchor, inherited)
  }
  return navigators
}

function preservesBranchNavigation(
  rows: ReadonlyArray<ChatTranscriptRow>,
  patch: ChatTranscriptRowPatch,
): boolean {
  if (patch.deleteCount !== 1 || patch.rows.length !== 1)
    return false
  const previous = rows[patch.index]
  const next = patch.rows[0]
  if (!previous || !next || previous.kind !== next.kind || previous.key !== next.key)
    return false
  if (previous.kind === 'message' && next.kind === 'message') {
    return previous.message.id === next.message.id
      && previous.message.branchId === next.message.branchId
      && previous.message.role === next.message.role
      && previous.message.runId === next.message.runId
      && previous.resultRunId === next.resultRunId
      && previous.ownsResultActions === next.ownsResultActions
      && previous.turnResult?.runId === next.turnResult?.runId
      && previous.turnResult?.branchId === next.turnResult?.branchId
      && previous.turnResult?.triggeringMessageId === next.turnResult?.triggeringMessageId
  }
  if (previous.kind === 'agent-turn' && next.kind === 'agent-turn') {
    if (previous.ownsResultActions !== next.ownsResultActions)
      return false
    if (!previous.ownsResultActions)
      return true
    return previous.turn.runId === next.turn.runId
      && previous.turn.branchId === next.turn.branchId
      && previous.turn.status === next.turn.status
      && previous.turn.triggeringMessageId === next.turn.triggeringMessageId
  }
  return true
}

function collectActiveBranchPath(
  activeBranchId: string,
  branchById: ReadonlyMap<string, LocalConversationBranch>,
): LocalConversationBranch[] {
  const path: LocalConversationBranch[] = []
  const visited = new Set<string>()
  let branch = branchById.get(activeBranchId)
  while (branch && !visited.has(branch.id)) {
    visited.add(branch.id)
    path.unshift(branch)
    branch = branch.parentBranchId ? branchById.get(branch.parentBranchId) : undefined
  }
  return path
}

function collectBranchGroups(
  branches: ReadonlyArray<LocalConversationBranch>,
  messages: ReadonlyArray<BranchMessage>,
): BranchGroup[] {
  const ordered = [...branches].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  )
  const groups = new Map<string, BranchGroup>()
  const messageById = new Map(messages.map(message => [message.id, message]))
  for (const { id, parentBranchId, forkedFromMessageId, navigation } of ordered) {
    if (navigation?.kind === 'empty')
      continue
    const fork = forkedFromMessageId ? messageById.get(forkedFromMessageId) : undefined
    const baseBranchId = navigation?.forkBranchId ?? fork?.branchId ?? parentBranchId
    const kind = navigation?.kind ?? (fork?.role === 'user' ? 'reply' : 'input')
    const key = forkedFromMessageId ? `${kind}:${forkedFromMessageId}` : 'root'
    let group = groups.get(key)
    if (!group) {
      const hasOriginal = navigation?.kind !== 'input' || navigation.originalInputId !== null
      group = {
        baseBranchId,
        branchIds: baseBranchId && hasOriginal ? [baseBranchId] : [],
        forkedFromMessageId,
        inputIds: new Map(),
        isReply: navigation?.kind === 'reply',
      }
      if (baseBranchId && navigation?.kind === 'input' && navigation.originalInputId)
        group.inputIds.set(baseBranchId, navigation.originalInputId)
      groups.set(key, group)
    }
    if (navigation?.kind === 'input')
      group.inputIds.set(id, navigation.inputId)
    group.branchIds.push(id)
  }
  return [...groups.values()]
}

function resolveActiveGroupBranchId(
  group: BranchGroup,
  activePath: ReadonlyArray<LocalConversationBranch>,
  activePathIds: ReadonlySet<string>,
): string | null {
  if (!group.branchIds.some(branchId => activePathIds.has(branchId)))
    return null
  return activePath.findLast(branch => group.branchIds.includes(branch.id))?.id ?? null
}

function resolveNavigatorTargetId(
  group: BranchGroup,
  activeGroupBranchId: string,
  messages: ReadonlyArray<BranchMessage>,
  actionTurns: ReadonlyArray<BranchTurn>,
  actionMessageIds: ReadonlySet<string>,
): string | null {
  const inputId = group.inputIds.get(activeGroupBranchId)
  if (inputId)
    return actionMessageIds.has(inputId) ? inputId : null
  if (group.baseBranchId === null)
    return messages.find(message => message.branchId === activeGroupBranchId && actionMessageIds.has(message.id))?.id ?? null
  const terminalTurnTarget = group.forkedFromMessageId
    ? resolveTerminalTurnTarget(activeGroupBranchId, group.forkedFromMessageId, actionTurns)
    : null
  if (terminalTurnTarget || group.isReply)
    return terminalTurnTarget
  if (activeGroupBranchId !== group.baseBranchId)
    return messages.find(message => message.branchId === activeGroupBranchId && actionMessageIds.has(message.id))?.id ?? null
  const forkIndex = messages.findIndex(message => message.id === group.forkedFromMessageId)
  return forkIndex >= 0 ? messages.slice(forkIndex + 1).find(message => message.branchId === activeGroupBranchId && actionMessageIds.has(message.id))?.id ?? null : null
}

function resolveTerminalTurnTarget(
  branchId: string,
  triggeringMessageId: string,
  actionTurns: ReadonlyArray<BranchTurn>,
): string | null {
  return actionTurns.find(turn => (
    turn.branchId === branchId
    && turn.triggeringMessageId === triggeringMessageId
    && turn.status !== 'queued'
    && turn.status !== 'running'
  ))?.runId ?? null
}
