import type { BrowserInteractionHandler, BrowserInteractionResult, BrowserPasswordInteraction, BrowserPrivateAccount, BrowserPrivateResponse, BrowserPrivateTarget } from '../../../shared/browser/browserInteraction'
import type { ApprovalService } from '../approvals/ApprovalService'
import { canUseBrowserAccounts, matchesBrowserPrivateReply } from '../../../shared/browser/browserInteraction'

function requestSummary(request: BrowserPasswordInteraction) {
  const field = request.mode === 'otp' ? '验证码' : request.mode === 'login' ? '账号和密码' : '密码'
  return `私密填写${field}${request.submit ? '并提交' : ''}`
}

interface PrivateRequest {
  interaction: BrowserPasswordInteraction
  runId: string
  operation: symbol
  signal: AbortSignal
  accounts: BrowserPrivateAccount[]
  reply?: BrowserInteractionResult
}

export class BrowserInteractionService {
  readonly #approvals: Pick<ApprovalService, 'request' | 'getReview' | 'resolveBrowserInput' | 'resolveLocalBrowserInput'>
  readonly #localActorId?: string
  readonly #requests = new Map<string, PrivateRequest>()

  constructor(approvals: Pick<ApprovalService, 'request' | 'getReview' | 'resolveBrowserInput' | 'resolveLocalBrowserInput'>, localActorId?: string) {
    this.#approvals = approvals
    this.#localActorId = localActorId
  }

  forTool(runId: string, toolCallId: string, toolName: string, runSignal: AbortSignal): BrowserInteractionHandler {
    const operation = Symbol('browser-operation')
    return async (message, parent) => {
      const signal = AbortSignal.any([parent, runSignal])
      signal.throwIfAborted()
      if (message.kind === 'local') {
        const request = this.#requests.get(message.requestId)
        if (request?.operation !== operation || request.interaction.sessionId !== message.sessionId || request.signal.aborted || request.reply)
          return { kind: 'denied' }
        if (!this.#localActorId) {
          request.reply = { kind: message.accept ? 'local' : 'denied' }
          const accepted = await this.#approvals.resolveLocalBrowserInput(message.requestId, message.accept)
          if (!accepted)
            request.reply = undefined
          return { kind: accepted ? 'approved' : 'denied' }
        }
        const review = this.#approvals.getReview(message.requestId)?.review
        if (!review)
          return { kind: 'denied' }
        const target = { approvalId: message.requestId, runId, reviewVersion: review.reviewVersion }
        const accepted = this.#complete(target, this.#localActorId, message.accept ? { kind: 'local' } : { kind: 'denied' })
        return { kind: accepted ? 'approved' : 'denied' }
      }
      const { interaction } = message
      let pending: PrivateRequest | undefined
      if (interaction.kind === 'password') {
        if (this.#requests.has(interaction.requestId) || toolName !== 'lexora_browser_act')
          return { kind: 'denied' }
        pending = { interaction, runId, operation, signal, accounts: canUseBrowserAccounts(interaction) ? message.accounts ?? [] : [] }
        this.#requests.set(interaction.requestId, pending)
      }
      try {
        const result = await this.#approvals.request({
          kind: 'browser',
          browserInteraction: interaction,
          arguments: {},
          reuseScopes: [],
          runId,
          runSignal,
          signal,
          toolCallId,
          toolName,
          summary: `${interaction.kind === 'certificate' ? '确认网站证书' : requestSummary(interaction)} · ${interaction.origin}`,
        })
        signal.throwIfAborted()
        if (result.decision !== 'approved_once')
          return { kind: 'denied' }
        return pending ? pending.reply ?? { kind: 'denied' } : { kind: 'approved' }
      }
      finally {
        if (pending)
          this.#requests.delete(pending.interaction.requestId)
      }
    }
  }

  #pending(target: BrowserPrivateTarget) {
    const request = this.#requests.get(target.approvalId)
    if (!request || request.reply || request.signal.aborted || request.runId !== target.runId)
      return
    const approval = this.#approvals.getReview(target.approvalId)
    if (approval?.status === 'pending' && approval.review?.complete && approval.review.reviewVersion === target.reviewVersion && Date.now() < Date.parse(approval.review.expiresAt))
      return request
  }

  accounts(target: BrowserPrivateTarget) {
    return { accounts: this.#pending(target)?.accounts ?? [] }
  }

  respond({ reply, ...target }: BrowserPrivateResponse, actorId: string) {
    return { accepted: this.#complete(target, actorId, reply) }
  }

  #complete(target: BrowserPrivateTarget, actorId: string, reply: Exclude<BrowserInteractionResult, { kind: 'approved' }>): boolean {
    const request = this.#pending(target)
    if (!request || (reply.kind !== 'local' && reply.kind !== 'denied' && !matchesBrowserPrivateReply(request.interaction, reply)))
      return false
    if (reply.kind === 'account' && !request.accounts.some(account => account.id === reply.id))
      return false
    if (!this.#approvals.resolveBrowserInput(target, actorId, reply.kind !== 'denied'))
      return false
    request.reply = reply
    return true
  }
}
