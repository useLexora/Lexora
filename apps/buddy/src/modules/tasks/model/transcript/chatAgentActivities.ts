import type { ChatAgentCompactionNode, ChatAgentNarrationNode, ChatAgentPanelNode, ChatAgentReasoningNode, ChatAgentToolNode, ChatAgentTurnNode } from './chatAgentTurn'
import type { ChatToolInputPhase } from './chatToolInput'
import type { ChatToolCategory, ChatToolIcon } from './chatToolRegistry'
import { getChatToolWaitPhase, isChatToolIssue } from './chatToolDisplay'
import { isChatToolInputPhase } from './chatToolInput'
import { getChatToolRegistration } from './chatToolRegistry'

export interface ChatAgentActivityGroup {
  /** Group is followed by newer content or its turn has ended; header suppresses live running state. */
  closed?: boolean
  id: string
  kind: 'activity-group'
  nodes: ReadonlyArray<ChatAgentReasoningNode | ChatAgentToolNode>
  issueCount: number
  toolCount: number
  pendingToolCount?: number
  reasoningCount: number
  approvalCount: number
  status: ChatToolInputPhase | 'running' | 'preparing' | 'awaiting_approval' | 'queued' | 'resource' | 'interrupted' | 'completed'
  icon: ChatToolIcon | 'reasoning'
  counts: ReadonlyArray<{ category: ChatToolCategory, count: number, files: number | null }>
}

export type ChatAgentActivitySummary = Omit<ChatAgentActivityGroup, 'nodes'>

export interface ChatAgentPanelGroup {
  id: string
  kind: 'panel-group'
  actor: ChatAgentPanelNode['actor'] | 'mixed'
  nodes: ReadonlyArray<ChatAgentPanelNode>
}

export type ChatAgentActivityRow = ChatAgentActivityGroup | ChatAgentNarrationNode | ChatAgentCompactionNode | ChatAgentPanelGroup

export function createChatAgentActivityProjector() {
  let source: ReadonlyArray<ChatAgentTurnNode> | null = null
  let sourceTurnClosed: boolean | null = null
  let rows: ReadonlyArray<ChatAgentActivityRow> = []

  return {
    project(nodes: ReadonlyArray<ChatAgentTurnNode>, turnClosed = false): ReadonlyArray<ChatAgentActivityRow> {
      if (source === nodes && sourceTurnClosed === turnClosed)
        return rows
      const previous = new Map(rows.map(row => [row.id, row]))
      const next: ChatAgentActivityRow[] = []
      let boundary = 'start'
      let members: Array<ChatAgentReasoningNode | ChatAgentToolNode> = []
      let panels: ChatAgentPanelNode[] = []
      function flush(closed: boolean) {
        if (!members.length)
          return
        const id = `activity:${boundary}`
        const cached = previous.get(id)
        next.push(cached?.kind === 'activity-group'
          && cached.closed === closed
          && cached.nodes.length === members.length
          && cached.nodes.every((node, index) => node === members[index])
          ? cached
          : summarizeGroup(id, members, closed))
        members = []
      }
      function flushPanels() {
        const first = panels[0]
        if (!first)
          return
        const id = `panel-group:${first.id}`
        const cached = previous.get(id)
        next.push(cached?.kind === 'panel-group'
          && cached.nodes.length === panels.length
          && cached.nodes.every((node, index) => node === panels[index])
          ? cached
          : { id, kind: 'panel-group', actor: panels.every(node => node.actor === first.actor) ? first.actor : 'mixed', nodes: panels })
        panels = []
      }
      for (const node of nodes) {
        if (node.kind === 'reasoning' || node.kind === 'tool') {
          flushPanels()
          members.push(node)
          continue
        }
        flush(true)
        if (node.kind === 'panel') {
          panels.push(node)
          boundary = node.id
          continue
        }
        flushPanels()
        next.push(node)
        boundary = node.id
      }
      flush(turnClosed)
      flushPanels()
      source = nodes
      sourceTurnClosed = turnClosed
      rows = next
      return rows
    },
  }
}

function summarizeGroup(id: string, nodes: ChatAgentActivityGroup['nodes'], closed: boolean): ChatAgentActivityGroup {
  const counts = new Map<ChatToolCategory, number>()
  const files = new Map<ChatToolCategory, Set<string> | null>()
  let issueCount = 0
  let toolCount = 0
  let pendingToolCount = 0
  let reasoningCount = 0
  let approvalCount = 0
  let running = false
  let preparing = false
  let resource = false
  let queued = false
  let generating = false
  let ready = false
  let interrupted = false
  let icon: ChatAgentActivityGroup['icon'] = 'reasoning'
  for (const node of nodes) {
    const waitPhase = node.kind === 'tool' ? getChatToolWaitPhase(node) : null
    generating ||= node.status === 'tool_input_generating'
    ready ||= node.status === 'tool_input_ready'
    resource ||= waitPhase === 'resource'
    queued ||= waitPhase === 'queued'
    const executionFinished = node.kind === 'tool' && node.executionPhase === 'finished'
    running ||= node.status === 'running' && !waitPhase && !executionFinished
    preparing ||= node.status === 'preparing' && !waitPhase && !executionFinished
    interrupted ||= node.status === 'interrupted' || node.status === 'cancelled'
    if (node.status === 'awaiting_approval')
      approvalCount++
    if (node.kind === 'reasoning') {
      reasoningCount++
      continue
    }
    const { category, icon: toolIcon } = getChatToolRegistration(node)
    icon = icon === 'reasoning' || icon === toolIcon ? toolIcon : 'activity'
    if (isChatToolInputPhase(node.status)) {
      pendingToolCount++
      continue
    }
    toolCount++
    counts.set(category, (counts.get(category) ?? 0) + 1)
    if (category === 'read' || category === 'create' || category === 'edit') {
      const p = node.presentation
      const path = p.card === 'read' || p.card === 'diff' ? p.path : ''
      if (!path) {
        files.set(category, null)
      }
      else if (files.get(category) !== null) {
        const paths = files.get(category) ?? new Set<string>()
        paths.add(path.replaceAll('\\', '/'))
        files.set(category, paths)
      }
    }
    if (isChatToolIssue(node))
      issueCount++
  }
  if (reasoningCount && (toolCount || pendingToolCount))
    icon = 'activity'
  const status = running ? 'running' : preparing ? 'preparing' : approvalCount ? 'awaiting_approval' : resource ? 'resource' : queued ? 'queued' : generating ? 'tool_input_generating' : ready ? 'tool_input_ready' : interrupted ? 'interrupted' : 'completed'
  return { id, kind: 'activity-group', closed, nodes, issueCount, toolCount, ...(pendingToolCount ? { pendingToolCount } : {}), reasoningCount, approvalCount, status, icon, counts: [...counts].map(([category, count]) => ({ category, count, files: files.get(category)?.size ?? null })) }
}
