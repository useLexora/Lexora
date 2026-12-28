import type { LocalExecution } from '../../shared/executions/executionPresentationApi'
import type { UserQuestionRequest, UserQuestionsChanged } from '../../shared/questions/userQuestionApi'
import type { DesktopRuntimeGateway } from './localChatIpc'
import { executionPresentationRpc } from '../../shared/executions/executionPresentationApi'
import { userQuestionRpc } from '../../shared/questions/userQuestionApi'

export interface AwaitingAnswerExecution {
  execution: LocalExecution
  questionId: string
  runId: string
}

export interface AwaitingAnswerResolution {
  awaiting: AwaitingAnswerExecution | null
  conversationId: string
  pendingQuestionIds: string[]
}

export function isSubtaskExecution(kind: LocalExecution['kind']): boolean {
  return kind === 'npc_child' || kind === 'actor_child'
}

/**
 * Resolves #4 awaiting_answer for a `questions.changed` event that reports a blocking wait:
 * the changed run still owns a pending question request and its execution is available.
 */
export async function resolveAwaitingAnswer(
  request: DesktopRuntimeGateway['request'],
  event: UserQuestionsChanged,
): Promise<AwaitingAnswerResolution> {
  const scope = { branchId: event.branchId, conversationId: event.conversationId }
  const questions = userQuestionRpc.list.response.parse(await request(userQuestionRpc.list.method, scope))
  const pending = questions.filter(question => question.status === 'pending')
  const pendingQuestionIds = pending.map(question => question.id)
  const candidate = (event.requestId
    ? pending.find(question => question.id === event.requestId && question.runId === event.runId)
    : undefined) ?? earliestPendingForRun(pending, event.runId)
  if (!candidate)
    return { awaiting: null, conversationId: event.conversationId, pendingQuestionIds }
  const executions = executionPresentationRpc.list.response.parse(
    await request(executionPresentationRpc.list.method, { ...scope, rootRunIds: [candidate.rootRunId] }),
  )
  const execution = executions.find(item => item.runId === candidate.runId)
  if (!execution)
    return { awaiting: null, conversationId: event.conversationId, pendingQuestionIds }
  return {
    awaiting: { execution, questionId: candidate.id, runId: candidate.runId },
    conversationId: event.conversationId,
    pendingQuestionIds,
  }
}

function earliestPendingForRun(pending: readonly UserQuestionRequest[], runId: string): UserQuestionRequest | undefined {
  return pending
    .filter(question => question.runId === runId)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0]
}

/** Keeps one notification per question request across repeated `questions.changed` events. */
export class AwaitingAnswerDedupe {
  readonly #notified = new Map<string, string>()

  has(questionId: string): boolean {
    return this.#notified.has(questionId)
  }

  track(conversationId: string, pendingQuestionIds: readonly string[]): void {
    const pending = new Set(pendingQuestionIds)
    for (const [questionId, conversation] of this.#notified) {
      if (conversation === conversationId && !pending.has(questionId))
        this.#notified.delete(questionId)
    }
  }

  mark(questionId: string, conversationId: string): void {
    this.#notified.set(questionId, conversationId)
  }
}
