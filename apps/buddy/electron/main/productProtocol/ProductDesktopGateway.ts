import type { z } from 'zod'
import type { ProductCommandMethod } from '../../../shared/productProtocol/methods'
import type { productCommandReceiptSchema } from '../../../shared/productProtocol/receipts'
import type { ProductRecoveryItem } from '../../../shared/runtime/productRecovery'
import type { DesktopRuntimeGateway } from '../local-chat/registrar'
import type { DesktopNotificationInbox } from '../notifications/DesktopNotificationInbox'
import type { DesktopCommandOutcome, DesktopReconciliationOutcome } from './DesktopProductCommands'
import type { ProductOutboxEvidence, ProductOutboxRecord, ProductRecoveryInput } from './ProductOutboxStore'
import { randomUUID } from 'node:crypto'
import { buddyComposerDraftSchema } from '../../../shared/conversation/composerDraft'
import { conversationResponseSchemas } from '../../../shared/conversation/conversationApi'
import { conversationArchivePolicySchema } from '../../../shared/conversation/conversationArchiveApi'
import { conversationTreeRpc } from '../../../shared/conversation/conversationTree'
import { APPROVAL_REVIEW_KINDS } from '../../../shared/permissions/approvalReviewPayload'
import { PRODUCT_PROTOCOL_VERSION } from '../../../shared/productProtocol/identity'
import { productCommandIntents } from '../../../shared/productProtocol/methods'
import { productConversationArchivePageSchema, productDraftSchema } from '../../../shared/productProtocol/queries'
import { decodeSafeProductRevision, encodeProductRevision } from '../../../shared/productProtocol/scalars'
import { desktopProductContentProject } from '../../../shared/productProtocol/transport'
import { userQuestionRpc } from '../../../shared/questions/userQuestionApi'
import { runsResponseSchemas } from '../../../shared/runs/runApi'
import { LocalChatCommandError, readLocalChatErrorCode } from '../../../shared/runtime/localChatError'
import { isDraftSubmissionMethod } from '../../../shared/runtime/productRecovery'
import { DesktopProductCommands, isBusinessFailure } from './DesktopProductCommands'
import { isProductOutboxOwner, productOutboxEvidence, productOutboxRecordId, ProductOutboxStore, productRecoveryDigest } from './ProductOutboxStore'
import { ProductRecoveryNotifications } from './ProductRecoveryNotifications'
import { acceptedSubmission, committedDraftReceipt, findRecoveryReview, recoveryRecordIds, reviewProductRecoveries } from './ProductRecoveryReview'
import { ProductRpcClient } from './ProductRpcClient'

const handoffGraceMs = 5_000
const turnMethods = new Set(['chat.startTurn', 'chat.editUserMessage', 'chat.regenerateAssistant', 'chat.executeCommand'])
const draftMethods = new Set(['composerDrafts.open', 'composerDrafts.save'])
const questionMethods = new Set(['questions.answer', 'questions.cancel', 'questions.retry'])
type Receipt = z.infer<typeof productCommandReceiptSchema>
type RequestOptions = NonNullable<Parameters<DesktopRuntimeGateway['request']>[2]>

export class ProductDesktopGateway implements DesktopRuntimeGateway {
  readonly #runtime: DesktopRuntimeGateway
  readonly #version: string
  readonly #commands: DesktopProductCommands
  readonly #stopState: () => void
  #client: Promise<ProductRpcClient> | null = null
  #current: ProductRpcClient | null = null
  readonly #delivering = new Set<{ client: ProductRpcClient, commandId: string }>()
  readonly #recoveryNotifications: ProductRecoveryNotifications
  #recoveryTail: Promise<unknown> = Promise.resolve()
  readonly #saving = new Set<Promise<unknown>>()
  readonly #issuedRecoveries = new Map<string, ProductOutboxEvidence>()
  readonly #directHandoffs = new Map<string, number>()
  #handoffTimer: ReturnType<typeof setTimeout> | undefined
  #generation = 0
  #ready = false
  #detach: (() => void) | null = null

  constructor(runtime: DesktopRuntimeGateway, directory: string, version: string, inbox: DesktopNotificationInbox, onNotificationError: (error: unknown) => void) {
    this.#runtime = runtime
    this.#version = version
    this.#commands = new DesktopProductCommands(new ProductOutboxStore(directory))
    this.#recoveryNotifications = new ProductRecoveryNotifications(inbox, () => this.#serialRecovery(() => this.#reviews()), onNotificationError)
    const onStateChange = (state: unknown) => {
      if (state && typeof state === 'object' && 'status' in state && state.status === 'ready') {
        this.#ready = true
        void this.#recoveryNotifications.resume()
      }
      else {
        this.#reset()
      }
    }
    this.#stopState = runtime.onStateChange(onStateChange)
    onStateChange(runtime.state)
  }

  get state(): unknown {
    return this.#runtime.state
  }

  onNotification: DesktopRuntimeGateway['onNotification'] = listener => this.#runtime.onNotification(listener)
  onStateChange: DesktopRuntimeGateway['onStateChange'] = listener => this.#runtime.onStateChange(listener)
  restart: DesktopRuntimeGateway['restart'] = () => this.#runtime.restart()

  async request(method: string, params: unknown, options?: RequestOptions): Promise<unknown> {
    const result = this.#request(method, params, options)
    if (method === 'composerDrafts.save') {
      this.#saving.add(result)
      try {
        return await result
      }
      finally {
        this.#saving.delete(result)
      }
    }
    return result
  }

  async #request(method: string, params: unknown, options?: RequestOptions, requiredClient?: ProductRpcClient): Promise<unknown> {
    if (method === 'conversations.listArchived' || method === 'conversations.getArchivePolicy') {
      const client = await this.#connect()
      const result = await client.request(method, params)
      if (this.#current !== client)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      if (method === 'conversations.getArchivePolicy')
        return conversationArchivePolicySchema.parse(result)
      const page = productConversationArchivePageSchema.parse(result)
      return { ...page, items: page.items.map(({ revision, ...item }) => ({ ...item, metadataRevision: decodeSafeProductRevision(revision) })) }
    }
    const productMethod = method === 'approvals.approve' || method === 'approvals.deny' ? 'approvals.resolve' : method
    if (!Object.hasOwn(productCommandIntents, productMethod))
      return this.#runtime.request(method, params, options)
    const client = requiredClient ?? await this.#connect()
    this.#assertClient(client)
    const input = objectInput(params)
    const intent = { ...input }
    const commandId = !questionMethods.has(method) && typeof intent.requestId === 'string' ? intent.requestId : options?.requestId ?? randomUUID()
    if (!requiredClient && /^recovery-[a-f0-9]{64}$/.test(commandId))
      throw gatewayError('VALIDATION_FAILED')
    if (!questionMethods.has(method))
      delete intent.requestId
    if (method === 'composerDrafts.open') {
      const current = objectInput(await client.request('composerDrafts.find', { scope: input.scope }))
      if (current.draft) {
        if (requiredClient)
          throw gatewayError('DRAFT_CONFLICT')
        const draft = objectInput(current.draft)
        return this.#runtime.request('composerDrafts.get', { draftId: draft.draftId }, options)
      }
      intent.expectedSlotRevision = current.slotRevision
    }
    if (draftMethods.has(method)) {
      const field = method === 'composerDrafts.open' ? 'initialContent' : 'content'
      intent[field] = desktopProductContentProject.response.parse(await this.#runtime.request(desktopProductContentProject.method, { content: input[field] }, options)).content
    }
    if (method === 'composerDrafts.copy' && intent.recoveredInput) {
      const recovered = objectInput(intent.recoveredInput)
      intent.recoveredInput = { ...recovered, content: desktopProductContentProject.response.parse(await this.#runtime.request(desktopProductContentProject.method, { content: recovered.content }, options)).content }
    }
    if (productMethod === 'approvals.resolve') {
      const conditions = objectInput(input.conditions)
      intent.runId = conditions.runId
      intent.reviewVersion = conditions.reviewVersion
      intent.decision = method === 'approvals.deny' ? 'denied' : input.scope === 'once' ? 'approved' : input.scope === 'persistent' ? 'approved_persistently' : `approved_for_${input.scope}`
      delete intent.conditions
      delete intent.scope
    }
    const actualMethod = productMethod === 'chat.queue.steer' && intent.targetRunId === null ? 'chat.queue.continue' : productMethod
    if (actualMethod === 'chat.queue.continue') {
      delete intent.targetRunId
      delete intent.expectedRunGeneration
    }
    for (const key of ['expectedRevision', 'expectedSourceRevision', 'expectedSlotRevision', 'expectedRunGeneration', 'expectedTitleRevision', 'expectedAssignmentRevision', 'readRevision']) {
      if (typeof intent[key] === 'number')
        intent[key] = encodeProductRevision(intent[key])
    }
    if (intent.expectedActiveRun && typeof intent.expectedActiveRun === 'object') {
      const active = objectInput(intent.expectedActiveRun)
      intent.expectedActiveRun = { ...active, generation: encodeProductRevision(Number(active.generation)) }
    }
    const recovery = draftMethods.has(method) || isDraftSubmissionMethod(method)
      ? async () => {
        const snapshot = await this.#recoveryInput(method, input, options?.recoveryScope)
        this.#assertClient(client)
        return snapshot
      }
      : undefined
    this.#assertClient(client)
    const delivery = { client, commandId }
    this.#delivering.add(delivery)
    let outcome: DesktopCommandOutcome | undefined
    let needsReview = true
    let handedOff = false
    try {
      outcome = await this.#commands.execute({ method: actualMethod as ProductCommandMethod, commandId, intent, recovery })
      this.#assertClient(client)
      const { record, state } = outcome
      const recoveryId = record.envelope || record.recovery ? productOutboxRecordId(record) : undefined
      if (state === 'not_accepted' || (state === 'decided' && record.receipt?.decision === 'rejected')) {
        const code = record.receipt?.errorCode ?? readLocalChatErrorCode({ code: outcome.errorCode }) ?? 'COMMAND_NOT_ACCEPTED'
        const retire = requiredClient || isBusinessFailure(outcome)
        if (retire) {
          needsReview = !await this.#commands.outbox.archive(record).catch(() => null)
        }
        else if (record.recovery && isDraftSubmissionMethod(method)) {
          const reviews = await this.#review([outcome], client, () => this.#assertClient(client)).catch(() => undefined)
          needsReview = reviews?.length !== 0
        }
        this.#assertClient(client)
        throw new LocalChatCommandError(code, 'not_applied', needsReview && !retire && record.recovery ? recoveryId : undefined)
      }
      if (state !== 'decided' || !record.receipt)
        throw new LocalChatCommandError(state === 'trust_changed' ? 'AUTHENTICATION_REQUIRED' : 'COMMAND_RESULT_UNKNOWN', 'indeterminate', recoveryId)
      if (record.recovery && isDraftSubmissionMethod(method) && !acceptedSubmission(record)?.draftReceipt)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      const project = () => this.#projectResult(client, method, input, record.receipt!, options, Boolean(requiredClient))
      // Retry only the read projection, never the command. If it remains unavailable
      // the original receipt and snapshot go through the normal recovery handoff.
      const result = await project().catch((error: unknown) => {
        this.#assertClient(client)
        if (!turnMethods.has(method) && !draftMethods.has(method))
          throw error
        return project()
      })
      this.#assertClient(client)
      if (recoveryId && record.recovery && isDraftSubmissionMethod(method)) {
        // An IPC result is not a durable renderer handoff. Keep the original
        // envelope available through a lost reply, crash, or failed local flush.
        const response = { ...objectInput(result), recoveryId }
        this.#issuedRecoveries.set(recoveryId, productOutboxEvidence(record))
        this.#directHandoffs.set(commandId, performance.now() + handoffGraceMs)
        this.#armHandoffTimer()
        handedOff = true
        needsReview = false
        return response
      }
      needsReview = !await this.#commands.outbox.archive(record).catch(() => null)
      this.#assertClient(client)
      return result
    }
    catch (error) {
      if (!outcome || error instanceof LocalChatCommandError)
        throw error
      const { record } = outcome
      // A projection failure does not undo an accepted command.
      const pending = this.#current === client && (record.recovery || (isDraftSubmissionMethod(method) && record.envelope))
      throw new LocalChatCommandError(readLocalChatErrorCode(error) ?? 'COMMAND_RESULT_UNKNOWN', 'indeterminate', pending ? productOutboxRecordId(record) : undefined)
    }
    finally {
      this.#delivering.delete(delivery)
      if (!needsReview && !handedOff && outcome) {
        const id = productOutboxRecordId(outcome.record)
        this.#issuedRecoveries.delete(id)
        this.#recoveryNotifications.withdraw(id)
      }
      if (needsReview || this.#recoveryNotifications.needsDraftCheck(method, input.draftId))
        void this.#recoveryNotifications.reconcile()
    }
  }

  // One deadline queue per connection. A normal acknowledgement runs directly;
  // only overdue handoffs wake recovery, once, and never redispatch the command.
  #armHandoffTimer() {
    if (this.#handoffTimer || !this.#directHandoffs.size)
      return
    let deadline = Infinity
    for (const expiresAt of this.#directHandoffs.values())
      deadline = Math.min(deadline, expiresAt)
    this.#handoffTimer = setTimeout(() => {
      this.#handoffTimer = undefined
      const now = performance.now()
      let expired = false
      for (const [id, expiresAt] of this.#directHandoffs) {
        if (expiresAt <= now) {
          this.#directHandoffs.delete(id)
          expired = true
        }
      }
      if (expired)
        void this.#recoveryNotifications.reconcile()
      this.#armHandoffTimer()
    }, Math.max(1, Math.ceil(deadline - performance.now())))
    this.#handoffTimer.unref()
  }

  async getIdentity() {
    return (await this.#connect()).identity
  }

  #serialRecovery<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.#generation
    const run = async () => {
      if (generation !== this.#generation)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      const result = await operation()
      if (generation !== this.#generation)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      return result
    }
    const pending = this.#recoveryTail.then(run, run)
    this.#recoveryTail = pending.catch(() => {})
    return pending
  }

  #assertClient(client: ProductRpcClient) {
    if (this.#current !== client)
      throw gatewayError('COMMAND_RESULT_UNKNOWN')
  }

  async #reviews() {
    const generation = this.#generation
    let connection: ProductRpcClient | null = null
    const assertCurrent = () => {
      if (generation !== this.#generation || (connection && connection !== this.#current))
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
    }
    const available = (record: ProductOutboxRecord) => !this.#directHandoffs.has(record.commandId) && !Array.from(this.#delivering).some(delivery =>
      delivery.commandId === record.commandId && isProductOutboxOwner(record.owner, delivery.client.identity))
    const records = (await this.#commands.outbox.list()).filter(record => available(record)
      && (record.method !== 'composerDrafts.save' || record.recovery?.scope || record.receipt?.decision === 'accepted'))
    assertCurrent()
    if (!records.length) {
      if (!this.#delivering.size && !this.#directHandoffs.size)
        this.#issuedRecoveries.clear()
      return []
    }
    connection = this.#ready ? await this.#connect().catch(() => null) : null
    assertCurrent()
    const outcomes = (await this.#commands.recover(records)).filter(outcome => available(outcome.record))
    assertCurrent()
    const reviews = (await this.#review(outcomes, connection, assertCurrent)).filter(review => available(review.record))
    if (this.#issuedRecoveries.size && !this.#delivering.size) {
      const active = new Set(reviews.map(review => review.item.id))
      for (const [id, issued] of this.#issuedRecoveries) {
        if (!this.#directHandoffs.has(issued.commandId) && !active.has(id) && !reviews.some(({ record }) => record.mergedCommandIds?.includes(issued.commandId) && isProductOutboxOwner(record.owner, issued.owner)))
          this.#issuedRecoveries.delete(id)
      }
    }
    return reviews
  }

  #review(outcomes: DesktopReconciliationOutcome[], connection: ProductRpcClient | null, assertCurrent: () => void) {
    return reviewProductRecoveries({ outcomes, connection, assertCurrent, outbox: this.#commands.outbox, readLocalDraft: draftId => this.#runtime.request('composerDrafts.get', { draftId }) })
  }

  recover(id?: string): Promise<ProductRecoveryItem[]> {
    return this.#serialRecovery(async () => {
      const reviews = await this.#reviews()
      this.#recoveryNotifications.replace(reviews)
      const review = id ? findRecoveryReview(reviews, id) : undefined
      const selected = id ? (review ? [review] : []) : reviews
      for (const { item, record } of selected) {
        if ((item.state === 'accepted' && item.draftReceipt) || item.canRestore)
          this.#issuedRecoveries.set(item.id, productOutboxEvidence(record))
      }
      return selected.map(entry => entry.item)
    })
  }

  acknowledgeRecovery(id: string): Promise<void> {
    const pending = this.#issuedRecoveries.get(id)?.accepted ? [] : [...this.#saving]
    return this.#serialRecovery(async () => {
      if (pending.length)
        await Promise.allSettled(pending)
      const client = await this.#connect()
      // A notification read is not a delivery. Archive the exact immutable receipt
      // and snapshot previously returned to this client, without a new global scan.
      this.#assertClient(client)
      const issued = this.#issuedRecoveries.get(id)
      let record: ProductOutboxRecord | ProductOutboxEvidence
      let members = [id]
      if (issued?.accepted) {
        record = issued
      }
      else {
        const review = findRecoveryReview(await this.#reviews(), id)
        this.#assertClient(client)
        if (!review) {
          this.#recoveryNotifications.withdraw(id)
          return
        }
        const { item } = review
        if (!issued || (item.state !== 'rejected' && item.state !== 'not_accepted') || !item.canRestore || !item.content
          || issued.recoveryDigest !== productRecoveryDigest(review.record.recovery)
          || (issued.commandId === review.record.commandId && issued.fingerprint !== review.record.fingerprint)) {
          throw gatewayError('COMMAND_RESULT_UNKNOWN')
        }
        record = review.record
        members = recoveryRecordIds(record)
      }
      if (!isProductOutboxOwner(record.owner, client.identity))
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      await this.#commands.outbox.archive(record)
      this.#assertClient(client)
      if (this.#directHandoffs.delete(record.commandId) && !this.#directHandoffs.size) {
        clearTimeout(this.#handoffTimer)
        this.#handoffTimer = undefined
      }
      for (const member of members)
        this.#issuedRecoveries.delete(member)
      this.#recoveryNotifications.withdraw(members[0]!)
    })
  }

  restoreRecovery(id: string): Promise<string> {
    const pending = [...this.#saving]
    return this.#serialRecovery(async () => {
      await Promise.allSettled(pending)
      return this.#restoreRecovery(id)
    })
  }

  async #restoreRecovery(id: string): Promise<string> {
    const client = await this.#connect()
    const review = findRecoveryReview(await this.#reviews(), id)
    this.#assertClient(client)
    if (!review)
      throw gatewayError('OBJECT_DELETED')
    const { record, item } = review
    const source = record.recovery
    if (!isProductOutboxOwner(record.owner, client.identity) || !item.canRestore || !source?.executionConfig)
      throw gatewayError('COMMAND_RESULT_UNKNOWN')
    const getDraft = async (draftId: string) => {
      const draft = productDraftSchema.nullable().parse(await client.request('composerDrafts.get', { draftId }))
      this.#assertClient(client)
      if (draft && (draft.draftId !== draftId || !draft.writable || draft.ownerDeviceId !== client.identity.deviceId))
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      return draft
    }
    let commandId = `recovery-${item.id}`
    for (const legacyId of recoveryRecordIds(record)) {
      let attempt = `recovery-${legacyId}`
      for (;;) {
        const previous = await this.#commands.outbox.read(outboxOwner(client), attempt)
        if (!previous)
          break
        const recovered = await this.#commands.reconcile(previous)
        this.#assertClient(client)
        if (!['composerDrafts.copy', 'composerDrafts.open'].includes(previous.method) || !['decided', 'not_accepted'].includes(recovered.state))
          throw gatewayError('COMMAND_RESULT_UNKNOWN')
        if (recovered.record.receipt?.decision === 'accepted') {
          const target = recovered.record.receipt.target.draftId
          if (!target || (previous.method === 'composerDrafts.copy' && recovered.record.receipt.target.sourceDraftId !== source.draftId)
            || (previous.method === 'composerDrafts.open' && target !== `recovered-${attempt.slice(9, 41)}`)) {
            throw gatewayError('COMMAND_RESULT_UNKNOWN')
          }
          const draft = await getDraft(target)
          if (draft) {
            if (draft.scope.kind !== 'task' || draft.scope.draftId !== target)
              throw gatewayError('COMMAND_RESULT_UNKNOWN')
            if (draft.revision === recovered.record.receipt.result.revision)
              return target
          }
        }
        await this.#commands.outbox.archive(recovered.record)
        // Never overwrite an edited copy. An explicit retry may create a new one.
        attempt = `recovery-${productRecoveryDigest({ previous: attempt })}`
      }
      if (legacyId === item.id)
        commandId = attempt
    }
    const current = await getDraft(source.draftId)
    const originalSpace = source.scope && 'spaceId' in source.scope ? source.scope.spaceId : null
    const spaceId = item.draftInput?.spaceId === undefined ? originalSpace : item.draftInput.spaceId
    let draftId: string
    if (current) {
      const draft = buddyComposerDraftSchema.parse(await this.#request('composerDrafts.copy', {
        sourceDraftId: source.draftId,
        expectedSourceRevision: current.revision,
        targetScope: { kind: 'task', spaceId },
        expectedSlotRevision: '0',
        recoveredInput: { content: source.content, executionConfig: source.executionConfig, modelSelection: source.modelSelection ?? null, participants: source.participants ?? null },
      }, { requestId: commandId }, client))
      draftId = draft.draftId
    }
    else {
      draftId = `recovered-${commandId.slice(9, 41)}`
      await this.#request('composerDrafts.open', {
        draftId,
        scope: { kind: 'task', draftId, spaceId },
        initialContent: source.content,
        initialExecutionConfig: source.executionConfig,
        initialModelSelection: source.modelSelection ?? null,
        ...(source.participants ? { initialParticipants: source.participants } : {}),
      }, { requestId: commandId }, client)
    }
    return draftId
  }

  async #recoveryInput(method: string, input: Record<string, unknown>, recoveryScope?: RequestOptions['recoveryScope']): Promise<ProductRecoveryInput | undefined> {
    let draft: z.infer<typeof buddyComposerDraftSchema>
    if (draftMethods.has(method)) {
      const opening = method === 'composerDrafts.open'
      draft = buddyComposerDraftSchema.parse({
        draftId: input.draftId,
        content: input[opening ? 'initialContent' : 'content'],
        modelSelection: input[opening ? 'initialModelSelection' : 'modelSelection'],
        executionConfig: input[opening ? 'initialExecutionConfig' : 'executionConfig'],
        participants: input[opening ? 'initialParticipants' : 'participants'],
        scope: opening ? input.scope : recoveryScope,
        revision: input.expectedRevision ?? 0,
        updatedAt: new Date().toISOString(),
      })
    }
    else {
      draft = buddyComposerDraftSchema.parse(await this.#runtime.request('composerDrafts.get', { draftId: input.draftId }))
      if (draft.revision !== input.expectedRevision)
        throw new LocalChatCommandError('DRAFT_CONFLICT', 'not_applied')
    }
    const { draftId, scope, revision, content, executionConfig, modelSelection, participants } = draft
    if (draftId !== input.draftId || (scope.kind === 'task' && scope.draftId !== draftId))
      throw gatewayError('VALIDATION_FAILED')
    return { draftId, scope, editSequence: String(revision), content, executionConfig, modelSelection, participants }
  }

  dispose(): void {
    this.#recoveryNotifications.dispose()
    this.#stopState()
    this.#reset(false)
  }

  #reset(withdraw = true): void {
    this.#generation += 1
    this.#ready = false
    if (withdraw)
      this.#recoveryNotifications.reset()
    this.#disconnect()
  }

  #disconnect(): void {
    const hadDirectHandoffs = this.#directHandoffs.size > 0
    clearTimeout(this.#handoffTimer)
    this.#handoffTimer = undefined
    this.#directHandoffs.clear()
    this.#issuedRecoveries.clear()
    const client = this.#current
    this.#current = null
    this.#client = null
    this.#detach?.()
    this.#detach = null
    client?.close()
    if (this.#ready && hadDirectHandoffs)
      void this.#recoveryNotifications.reconcile()
  }

  #connect(): Promise<ProductRpcClient> {
    if (!this.#ready)
      return Promise.reject(gatewayError('RUNTIME_UNAVAILABLE'))
    if (this.#client)
      return this.#client
    const generation = this.#generation
    const client = new ProductRpcClient({
      send: frame => this.#runtime.request('product.exchange', { frame }).then(() => {}),
      subscribe: listener => this.#runtime.onNotification((notification) => {
        if (notification.method !== 'product.frame')
          return
        const value = notification.params
        if (value && typeof value === 'object' && 'frame' in value && typeof value.frame === 'string')
          listener(value.frame)
      }),
      close: () => {
        if (this.#current === client)
          this.#disconnect()
      },
    })
    this.#current = client
    this.#client = client.initialize({ protocol: { major: PRODUCT_PROTOCOL_VERSION.major, minMinor: PRODUCT_PROTOCOL_VERSION.minor, maxMinor: PRODUCT_PROTOCOL_VERSION.minor }, client: { kind: 'desktop', version: this.#version }, supportedContentKinds: ['buddy-user-content-v1'], supportedReviewKinds: [...APPROVAL_REVIEW_KINDS] }).then(() => {
      if (generation !== this.#generation || this.#current !== client) {
        client.close()
        throw gatewayError('RUNTIME_UNAVAILABLE')
      }
      this.#detach = this.#commands.attach(client)
      return client
    })
    return this.#client
  }

  async #projectResult(client: ProductRpcClient, method: string, input: Record<string, unknown>, receipt: Receipt, options?: { timeoutMs?: number, requestId?: string }, restoring = false): Promise<unknown> {
    const read = async (method: string, params: unknown) => {
      this.#assertClient(client)
      const value = await this.#runtime.request(method, params, options)
      this.#assertClient(client)
      return value
    }
    const draftReceipt = committedDraftReceipt(receipt, input.draftId, input.expectedRevision)
    if (isDraftSubmissionMethod(method) && (!draftReceipt || !receipt.target.conversationId || !receipt.target.branchId))
      throw gatewayError('COMMAND_RESULT_UNKNOWN')
    if (questionMethods.has(method)) {
      const questions = userQuestionRpc.list.response.parse(await read('questions.list', { conversationId: input.conversationId, branchId: input.branchId }))
      const question = questions.find(question => question.id === receipt.target.questionId)
      if (!question)
        throw gatewayError('OBJECT_DELETED')
      return question
    }
    if (turnMethods.has(method)) {
      const { runId, conversationId, branchId, messageId } = receipt.target
      if (!runId)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      const run = runsResponseSchemas.run.parse(await read('runs.get', { runId }))
      if (run.id !== runId || (conversationId && run.conversationId !== conversationId) || (branchId && run.branchId !== branchId)
        || (input.conversationId && run.conversationId !== input.conversationId) || (messageId && run.triggeringMessageId !== messageId)) {
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      }
      let userMessage = null
      if (run.purpose === 'chat' && run.triggeringMessageId) {
        const { detail } = conversationTreeRpc
        const page = detail.response.parse(await read(detail.method, { kind: 'question', conversationId: run.conversationId, branchId: run.branchId, messageId: run.triggeringMessageId }))
        const item = page.items[0]
        if (item?.kind !== 'message' || item.id !== run.triggeringMessageId || item.conversationId !== run.conversationId || item.role !== 'user')
          throw gatewayError('VALIDATION_FAILED')
        const { kind: _, ...message } = item
        userMessage = message
      }
      return { conversationId: run.conversationId, branchId: run.branchId, runId: run.id, run, userMessage, draftReceipt: draftReceipt ?? null }
    }
    if (draftMethods.has(method) || method === 'composerDrafts.copy') {
      const { draftId, sourceDraftId } = receipt.target
      if (!draftId || (receipt.result.draftId && receipt.result.draftId !== draftId)
        || (method === 'composerDrafts.save' && (draftId !== input.draftId || receipt.result.revision !== String(Number(input.expectedRevision) + 1)
          || (receipt.result.sourceRevision && receipt.result.sourceRevision !== String(input.expectedRevision))))
        || (restoring && (method === 'composerDrafts.open' ? draftId !== input.draftId : sourceDraftId !== input.sourceDraftId))) {
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      }
      const draft = buddyComposerDraftSchema.parse(await read('composerDrafts.get', { draftId }))
      if (draft.draftId !== receipt.target.draftId || (restoring && (draft.scope.kind !== 'task' || draft.scope.draftId !== draft.draftId))
        || ((method === 'composerDrafts.save' || restoring) && draft.revision !== decodeSafeProductRevision(receipt.result.revision!))) {
        throw gatewayError('DRAFT_CONFLICT')
      }
      return draft
    }
    if (method === 'composerDrafts.discard')
      return receipt.result.discarded === true
    if (method === 'chat.queue.enqueue') {
      if (!receipt.target.queueId)
        throw gatewayError('COMMAND_RESULT_UNKNOWN')
      return { id: receipt.target.queueId, conversationId: receipt.target.conversationId, branchId: receipt.target.branchId, draftReceipt }
    }
    if (method === 'chat.queue.cancel')
      return receipt.result.cancelled === true
    if (method === 'chat.queue.steer')
      return 'accepted'
    if (method === 'chat.cancel')
      return read('runs.get', { runId: receipt.target.runId })
    if (method === 'approvals.approve' || method === 'approvals.deny') {
      const approvals = await read('approvals.list', { runId: receipt.target.runId }) as Array<{ id: string }>
      const approval = approvals.find(approval => approval.id === receipt.target.approvalId)
      if (!approval)
        throw gatewayError('OBJECT_DELETED')
      return approval
    }
    if (method === 'conversations.forkBranch') {
      const branches = conversationResponseSchemas.conversationBranches.parse(await read('conversations.listBranches', { conversationId: input.conversationId }))
      const branch = branches.find(branch => branch.id === receipt.target.branchId && branch.conversationId === input.conversationId)
      if (!branch)
        throw gatewayError('OBJECT_DELETED')
      return branch
    }
    if (method === 'conversations.delete')
      return true
    if (method === 'conversations.archive')
      return receipt.result.archived === true
    if (method === 'conversations.restoreArchive')
      return receipt.result.restored === true
    if (method === 'conversations.deleteArchived' || method === 'conversations.deleteLegacyRemoved')
      return receipt.result.deleted === true
    if (method === 'conversations.setArchivePolicy')
      return conversationArchivePolicySchema.parse(receipt.result.archivePolicy)
    if (method === 'taskMarks.delete')
      return { ok: true }
    if (method === 'conversations.addMember' || method === 'conversations.removeMember')
      return read('conversations.listMembers', { conversationId: input.conversationId })
    if (method.startsWith('conversations.'))
      return read('conversations.get', { conversationId: input.conversationId })
    if (method === 'taskMarks.create' || method === 'taskMarks.update') {
      const marks = await read('taskMarks.list', {}) as Array<{ id: string }>
      return marks.find(mark => mark.id === receipt.target.markId)
    }
    if (method.startsWith('taskMarks.')) {
      const states = await read('taskMarks.states', { conversationIds: [input.conversationId] }) as unknown[]
      return states[0]
    }
    throw gatewayError('METHOD_NOT_AVAILABLE')
  }
}

function objectInput(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw gatewayError('VALIDATION_FAILED')
  return value as Record<string, unknown>
}
function gatewayError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

function outboxOwner(client: ProductRpcClient) {
  const { serviceId, profileId, dataGeneration, deviceId } = client.identity
  return { serviceId, profileId, dataGeneration, deviceId }
}
