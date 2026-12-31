import type { KeyObject } from 'node:crypto'
import type { BuddyCapabilityContext } from '../../agent/extensions/BuddyCapability'
import type { ExecutionRepository } from '../../storage/executionRepository'
import { createHmac, generateKeySync } from 'node:crypto'
import { McpClientError } from './mcpErrors'

let ownerKey: KeyObject | undefined

// Read the active turn at dispatch, not when registering tools on a reusable session.
export function mcpToolOwner(
  connectorId: string,
  context: Pick<BuddyCapabilityContext, 'conversationId' | 'getRunId' | 'getActorId' | 'getTurn'>,
  executions: Pick<ExecutionRepository, 'find'>,
): string {
  const runId = context.getRunId()
  const actorId = context.getActorId?.()
  if (!runId || !actorId || !context.conversationId)
    throw new McpClientError('MCP_ACCESS_DENIED')
  const turn = context.getTurn?.()
  if (!turn || turn.signal.aborted)
    throw new McpClientError('MCP_ACCESS_DENIED')
  const execution = executions.find(runId)
  if (!execution || execution.cancelRequestedAt || execution.phase === 'closing' || execution.phase === 'closed')
    throw new McpClientError('MCP_ACCESS_DENIED')
  const { run } = execution
  if (run.id !== runId || run.status !== 'running' || run.generation !== turn.generation || !run.threadId
    || run.conversationId !== context.conversationId || run.buddyId !== actorId) {
    throw new McpClientError('MCP_ACCESS_DENIED')
  }
  // A resumed NPC keeps its thread; parallel instances of the same definition do not.
  ownerKey ??= generateKeySync('hmac', { length: 256 })
  return createHmac('sha256', ownerKey).update(JSON.stringify([connectorId, run.conversationId, actorId, run.threadId])).digest('hex')
}
