import type { ProductIdentity } from '../../../shared/productProtocol/identity'
import type { ProductCommandMethod } from '../../../shared/productProtocol/methods'
import type { ProductOutboxRecord, ProductOutboxStore, ProductRecoverySource } from './ProductOutboxStore'
import { productCommandLookupSchema, productCommandResultSchema } from '../../../shared/productProtocol/receipts'
import { isConfirmedAbsent, isProductOutboxOwner } from './ProductOutboxStore'
import { ProductRequestNotSentError, ProductResponseError } from './ProductRpcClient'

export interface DesktopProductConnection {
  readonly identity: ProductIdentity
  request: (method: string, params: unknown) => Promise<unknown>
}
export interface DesktopReconciliationOutcome {
  state: 'decided' | 'not_accepted' | 'unknown' | 'trust_changed' | 'connection_replaced'
  record: ProductOutboxRecord
  errorCode?: string
}

export type DesktopCommandOutcome = DesktopReconciliationOutcome | { state: 'blocked', record: ProductOutboxRecord }
interface CommandInput { method: ProductCommandMethod, commandId: string, intent: unknown, recovery?: ProductRecoverySource }

export class DesktopProductCommands {
  #connection: DesktopProductConnection | null = null
  #commands = new Map<string, Promise<DesktopCommandOutcome>>()

  readonly outbox: ProductOutboxStore

  constructor(outbox: ProductOutboxStore) {
    this.outbox = outbox
  }

  attach(connection: DesktopProductConnection): () => void {
    this.#connection = connection
    return () => {
      if (this.#connection === connection)
        this.#connection = null
    }
  }

  execute(input: CommandInput): Promise<DesktopCommandOutcome> {
    const connection = this.#connection
    if (!connection)
      return Promise.reject(new Error('PRODUCT_CONNECTION_UNAVAILABLE'))
    const key = commandKey(connection.identity, input.commandId)
    const prior = this.#commands.get(key)
    const run = () => this.#execute(connection, input)
    const next = prior ? prior.then(run, run) : run()
    this.#commands.set(key, next)
    void next.finally(() => {
      if (this.#commands.get(key) === next)
        this.#commands.delete(key)
    }).catch(() => {})
    return next
  }

  async #execute(connection: DesktopProductConnection, input: CommandInput): Promise<DesktopCommandOutcome> {
    const admit = () => this.outbox.create({
      identity: connection.identity,
      method: input.method,
      envelope: { commandId: input.commandId, dataGeneration: connection.identity.dataGeneration, expectedServiceInstanceId: connection.identity.serviceInstanceId, intent: input.intent },
      recovery: input.recovery,
      initialState: input.method === 'composerDrafts.save' || input.method === 'chat.startTurn' ? 'uncertain' : 'prepared',
    })
    let admission = await admit()
    while (admission.status === 'blocked') {
      const { record } = admission
      if (this.#connection !== connection)
        return { state: 'connection_replaced', record }
      if (record.receipt || this.#commands.has(commandKey(record.owner, record.commandId)))
        return { state: 'blocked', record }
      const prior = await this.reconcile(record)
      if (this.#connection !== connection)
        return { state: 'connection_replaced', record: prior.record }
      if (prior.state !== 'not_accepted' && prior.state !== 'decided' && prior.record.envelope)
        return { state: 'blocked', record: prior.record }
      admission = await admit()
    }
    const { record } = admission
    if (admission.status === 'existing')
      return this.#connection === connection ? this.#reconcile(record) : { state: 'connection_replaced', record }
    if (record.state === 'prepared' && this.#connection !== connection)
      return { state: 'connection_replaced', record }
    const uncertain = record.state === 'uncertain' ? record : await this.outbox.markUncertain(record)
    if (this.#connection !== connection)
      return { state: 'connection_replaced', record: await this.outbox.confirmAbsent(uncertain) }
    try {
      const result = productCommandResultSchema.parse(await connection.request(record.method, record.envelope))
      const decided = await this.outbox.decide(uncertain, result.receipt)
      return { state: this.#connection === connection ? 'decided' : 'connection_replaced', record: decided }
    }
    catch (error) {
      let observed = uncertain
      if (error instanceof ProductRequestNotSentError || (error instanceof ProductResponseError && error.acceptance === 'not_accepted'))
        observed = await this.outbox.confirmAbsent(uncertain)
      else if (error instanceof ProductResponseError)
        observed = await this.outbox.observeDispatch(uncertain)
      if (this.#connection !== connection)
        return { state: 'connection_replaced', record: observed }
      const outcome = await this.#reconcile(observed)
      return outcome.state === 'not_accepted' && error instanceof ProductResponseError && error.acceptance === 'not_accepted' ? { ...outcome, errorCode: error.code } : outcome
    }
  }

  async reconcile(record: ProductOutboxRecord): Promise<DesktopReconciliationOutcome> {
    const pending = this.#commands.get(commandKey(record.owner, record.commandId))
    if (pending)
      await pending.catch(() => {})
    return this.#reconcile(await this.outbox.read(record.owner, record.commandId) ?? record)
  }

  async #reconcile(record: ProductOutboxRecord): Promise<DesktopReconciliationOutcome> {
    const connection = this.#connection
    if (!connection)
      return { state: 'unknown', record }
    if (!isProductOutboxOwner(record.owner, connection.identity))
      return { state: 'trust_changed', record }
    if (record.state === 'decided')
      return { state: 'decided', record }
    if (isConfirmedAbsent(record))
      return { state: 'not_accepted', record }
    try {
      const result = productCommandLookupSchema.parse(await connection.request('commands.get', { dataGeneration: record.owner.dataGeneration, commandId: record.commandId }))
      if (this.#connection !== connection)
        return { state: 'connection_replaced', record }
      if (result.lookup === 'decided') {
        const decided = await this.outbox.decide(record, result.receipt)
        return { state: this.#connection === connection ? 'decided' : 'connection_replaced', record: decided }
      }
      let current = record
      if (result.lookup === 'pending')
        current = await this.outbox.observeDispatch(record)
      // A lookup can overtake an unobserved dispatch on the same service instance.
      else if (record.absenceCheckSafe || record.state === 'prepared' || (record.envelope && record.envelope.expectedServiceInstanceId !== connection.identity.serviceInstanceId))
        current = await this.outbox.confirmAbsent(record)
      const state = current.state === 'decided' ? 'decided' : isConfirmedAbsent(current) ? 'not_accepted' : 'unknown'
      return { state: this.#connection === connection ? state : 'connection_replaced', record: current }
    }
    catch {
      return { state: this.#connection === connection ? 'unknown' : 'connection_replaced', record }
    }
  }

  async recover(records?: ProductOutboxRecord[]): Promise<DesktopReconciliationOutcome[]> {
    const outcomes: DesktopReconciliationOutcome[] = []
    const connection = this.#connection
    for (const record of records ?? await this.outbox.list()) {
      if (connection !== this.#connection)
        break
      if (!record.envelope && !record.recovery)
        continue
      const outcome = await this.reconcile(record)
      if (connection !== this.#connection)
        break
      if (!outcome.record.envelope && !outcome.record.recovery)
        continue
      if (isBusinessFailure(outcome))
        await this.outbox.archive(outcome.record)
      else
        outcomes.push(outcome)
    }
    return outcomes
  }
}

// These operations report errors to their own editor/control, not the composer.
// Never use this shortcut for a retained input or an unrecognized legacy method.
const businessMethods = new Set<ProductCommandMethod>([
  'approvals.resolve',
  'chat.regenerateAssistant',
  'chat.cancel',
  'chat.queue.cancel',
  'chat.queue.continue',
  'chat.queue.steer',
  'composerDrafts.discard',
  'composerDrafts.copy',
  'questions.answer',
  'questions.cancel',
  'questions.retry',
  'desktop.open',
  'conversations.rename',
  'conversations.delete',
  'conversations.archive',
  'conversations.restoreArchive',
  'conversations.deleteArchived',
  'conversations.deleteLegacyRemoved',
  'conversations.setArchivePolicy',
  'conversations.forkBranch',
  'conversations.activateBranch',
  'conversations.setPermissionSettings',
  'conversations.setBuddy',
  'conversations.addMember',
  'conversations.removeMember',
  'conversations.moveToSpace',
  'conversations.setModelSelection',
  'taskMarks.create',
  'taskMarks.update',
  'taskMarks.delete',
  'taskMarks.assign',
  'taskMarks.acknowledgeRunResult',
  'taskMarks.setRead',
  'taskMarks.clear',
])
export function isBusinessFailure({ state, record }: DesktopReconciliationOutcome): boolean {
  return (state === 'not_accepted' || (state === 'decided' && record.receipt?.decision === 'rejected'))
    && !record.recovery && businessMethods.has(record.method as ProductCommandMethod)
}

function commandKey(owner: Pick<ProductIdentity, 'serviceId' | 'profileId' | 'dataGeneration' | 'deviceId'>, commandId: string): string {
  return JSON.stringify([owner.serviceId, owner.profileId, owner.dataGeneration, owner.deviceId, commandId])
}
