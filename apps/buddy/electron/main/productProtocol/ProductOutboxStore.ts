import type { ProductIdentity } from '../../../shared/productProtocol/identity'
import type { ProductCommandMethod } from '../../../shared/productProtocol/methods'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { isMissing, readStorageJson, syncStorageDirectory, writeStorageJson } from '../../../platform/storage/storageFiles'
import { buddyUserContentV1Schema } from '../../../shared/conversation/buddyUserContent'
import { buddyComposerDraftExecutionConfigSchema, buddyComposerDraftModelSelectionSchema, buddyComposerDraftScopeSchema, buddyDraftParticipantsSchema } from '../../../shared/conversation/composerDraft'
import { productIdentitySchema } from '../../../shared/productProtocol/identity'
import { PRODUCT_LIMITS } from '../../../shared/productProtocol/limits'
import { getProductMethod } from '../../../shared/productProtocol/methods'
import { productCommandReceiptSchema } from '../../../shared/productProtocol/receipts'
import { productIdSchema, productRevisionSchema } from '../../../shared/productProtocol/scalars'
import { isDraftSubmissionMethod } from '../../../shared/runtime/productRecovery'

const ownerSchema = productIdentitySchema.pick({ serviceId: true, profileId: true, dataGeneration: true, deviceId: true })
const envelopeSchema = z.object({ dataGeneration: productIdSchema, commandId: productIdSchema, expectedServiceInstanceId: productIdSchema, intent: z.unknown() }).strict()
const recoverySchema = z.object({ draftId: productIdSchema, scope: buddyComposerDraftScopeSchema.optional(), editSequence: productRevisionSchema, content: buddyUserContentV1Schema, executionConfig: buddyComposerDraftExecutionConfigSchema.optional(), modelSelection: buddyComposerDraftModelSelectionSchema.nullable().optional(), participants: buddyDraftParticipantsSchema.nullable().optional() }).strict()
const recordSchema = z.object({
  version: z.literal(1),
  owner: ownerSchema,
  commandId: productIdSchema,
  method: productIdSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  state: z.enum(['prepared', 'uncertain', 'not_accepted', 'decided']),
  absenceCheckSafe: z.literal(true).optional(),
  envelope: envelopeSchema.nullable(),
  recovery: recoverySchema.nullable(),
  mergedCommandIds: z.array(productIdSchema).optional(),
  receipt: productCommandReceiptSchema.nullable(),
}).strict().refine(record => (record.state === 'decided') === (record.receipt !== null))
export type ProductOutboxRecord = z.infer<typeof recordSchema>
export type ProductOutboxOwner = z.infer<typeof ownerSchema>
export type ProductRecoveryInput = z.infer<typeof recoverySchema>
export type ProductOutboxEnvelope = z.infer<typeof envelopeSchema>
export type ProductRecoverySource = ProductRecoveryInput | (() => Promise<ProductRecoveryInput | undefined>)
interface ExistingAdmission { status: 'existing' | 'blocked', record: ProductOutboxRecord }
const maxRecordBytes = PRODUCT_LIMITS.frameBytes * 2

// Retain the archive comparison values while the renderer flushes its journal,
// not another in-memory copy of the user's input. Nothing new is persisted.
export function productOutboxEvidence(record: ProductOutboxRecord) {
  const { owner, commandId, fingerprint, state, recovery, receipt } = record
  return { owner, commandId, fingerprint, state, accepted: receipt?.decision === 'accepted', recoveryDigest: digest(recovery), receiptDigest: digest(receipt) }
}
export type ProductOutboxEvidence = ReturnType<typeof productOutboxEvidence>

export class ProductOutboxStore {
  #tail: Promise<unknown> = Promise.resolve()

  readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  async create(input: {
    identity: ProductIdentity
    method: ProductCommandMethod
    envelope: ProductOutboxEnvelope
    recovery?: ProductRecoverySource
    initialState?: 'prepared' | 'uncertain'
  }): Promise<ExistingAdmission | { status: 'created', record: ProductOutboxRecord }> {
    const method = getProductMethod(input.method)
    if (!method?.command)
      throw new Error('OUTBOX_INVALID_METHOD')
    const envelope = envelopeSchema.parse(method.input.parse(input.envelope))
    const owner = ownerSchema.parse({ serviceId: input.identity.serviceId, profileId: input.identity.profileId, dataGeneration: input.identity.dataGeneration, deviceId: input.identity.deviceId })
    if (envelope.dataGeneration !== owner.dataGeneration)
      throw new Error('OUTBOX_IDENTITY_CHANGED')
    const fingerprint = digest({ method: input.method, dataGeneration: envelope.dataGeneration, commandId: envelope.commandId, intent: envelope.intent })
    const submission = submissionDraft(input.method, envelope.intent)
    const prior = (snapshot?: ProductRecoveryInput | 'loading') => this.#admission(owner, envelope.commandId, fingerprint, submission, snapshot)
    let recovery = input.recovery
    if (typeof recovery === 'function') {
      const existing = await this.#serial(() => prior('loading'))
      if (existing)
        return existing
      try {
        recovery = await recovery()
      }
      catch (error) {
        const competing = await this.#serial(prior)
        if (competing)
          return competing
        throw error
      }
    }
    return this.#serial(async () => {
      const existing = await prior(recovery)
      if (existing)
        return existing
      const record = recordSchema.parse({ version: 1, owner, commandId: envelope.commandId, method: input.method, fingerprint, createdAt: new Date().toISOString(), state: input.initialState ?? 'prepared', envelope, recovery: recovery ?? null, receipt: null })
      await this.#write(record)
      return { status: 'created', record }
    })
  }

  async #admission(owner: ProductOutboxOwner, commandId: string, fingerprint: string, submission?: SubmissionDraft, snapshot?: ProductRecoveryInput | 'loading'): Promise<ExistingAdmission | undefined> {
    const existing = await this.#read(owner, commandId)
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error('OUTBOX_COMMAND_ID_REUSED')
      return { status: 'existing', record: existing }
    }
    if (submission) {
      for await (const record of this.#activeRecords()) {
        if (!isProductOutboxOwner(record.owner, owner) || isConfirmedAbsent(record) || record.receipt?.decision === 'rejected')
          continue
        const previous = submissionDraft(record.method, record.envelope?.intent)
        if (previous?.draftId !== submission.draftId)
          continue
        // An unknown dispatch still owns the whole draft. After admission only an
        // independently captured, newer input may pass while delivery finishes.
        if (record.receipt?.decision === 'accepted' && previous.revision && submission.revision && BigInt(submission.revision) > BigInt(previous.revision)
          && record.recovery?.draftId === previous.draftId && record.recovery.editSequence === previous.revision
          && (snapshot === 'loading' || (snapshot?.draftId === submission.draftId && snapshot.editSequence === submission.revision
            && !isDeepStrictEqual(snapshot.content, record.recovery.content)))) {
          continue
        }
        return { status: 'blocked', record }
      }
    }
  }

  read(owner: ProductOutboxOwner, commandId: string): Promise<ProductOutboxRecord | null> {
    return this.#serial(() => this.#read(ownerSchema.parse(owner), productIdSchema.parse(commandId)))
  }

  list(): Promise<ProductOutboxRecord[]> {
    return this.#serial(async () => {
      const records: ProductOutboxRecord[] = []
      for await (const record of this.#activeRecords())
        records.push(record)
      return records
    })
  }

  async* #activeRecords() {
    const names = await readdir(this.directory).catch((error) => {
      if (!isMissing(error))
        throw error
      return []
    })
    for (const name of names.sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(name))
        continue
      const record = recordSchema.parse(await readStorageJson(join(this.directory, name), maxRecordBytes))
      if (name !== recordName(record.owner, record.commandId))
        throw new Error('OUTBOX_IDENTITY_CHANGED')
      validateRecord(record)
      yield record
    }
  }

  markUncertain(record: ProductOutboxRecord): Promise<ProductOutboxRecord> {
    return this.#update(record, current => current.state === 'prepared' ? { ...current, state: 'uncertain' } : current)
  }

  observeDispatch(record: ProductOutboxRecord): Promise<ProductOutboxRecord> {
    return this.#update(record, current => current.state === 'decided' || current.absenceCheckSafe ? current : { ...current, state: 'uncertain', absenceCheckSafe: true })
  }

  confirmAbsent(record: ProductOutboxRecord): Promise<ProductOutboxRecord> {
    return this.#update(record, current => current.state === 'decided' || isConfirmedAbsent(current) ? current : { ...current, state: 'not_accepted', absenceCheckSafe: true })
  }

  decide(record: ProductOutboxRecord, receipt: z.infer<typeof productCommandReceiptSchema>): Promise<ProductOutboxRecord> {
    const parsed = productCommandReceiptSchema.parse(receipt)
    if (parsed.dataGeneration !== record.owner.dataGeneration || parsed.commandId !== record.commandId || parsed.method !== record.method)
      throw new Error('OUTBOX_RECEIPT_MISMATCH')
    return this.#update(record, (current) => {
      if (current.receipt) {
        if (digest(current.receipt) !== digest(parsed))
          throw new Error('OUTBOX_RECEIPT_CHANGED')
        return current
      }
      const { absenceCheckSafe: _, ...original } = current
      return { ...original, state: 'decided', receipt: parsed }
    })
  }

  async mergeRecovery(representative: ProductOutboxRecord, duplicates: ProductOutboxRecord[]): Promise<ProductOutboxRecord> {
    return this.#serial(async () => {
      const retained = await this.#currentRecovery(representative)
      const members = []
      for (const duplicate of duplicates)
        members.push(await this.#currentRecovery(duplicate))
      const ids = new Set(retained.mergedCommandIds)
      for (const member of members) {
        ids.add(member.commandId)
        for (const id of member.mergedCommandIds ?? [])
          ids.add(id)
      }
      const merged = { ...retained, mergedCommandIds: [...ids].sort() }
      await this.#write(merged)
      for (const member of members)
        await this.#archive(member)
      return merged
    })
  }

  async #currentRecovery(record: ProductOutboxRecord) {
    const current = await this.#read(record.owner, record.commandId)
    if (!current?.recovery || current.fingerprint !== record.fingerprint || current.state !== record.state || digest(current.recovery) !== digest(record.recovery) || digest(current.receipt) !== digest(record.receipt))
      throw new Error('OUTBOX_RECORD_CHANGED')
    return current
  }

  archive(record: ProductOutboxRecord | ProductOutboxEvidence): Promise<ProductOutboxRecord> {
    return this.#serial(async () => {
      const current = await this.#read(record.owner, record.commandId)
      if (!current || current.fingerprint !== record.fingerprint)
        throw new Error('OUTBOX_RECORD_CHANGED')
      if (!current.envelope && !current.recovery)
        return current
      const expected = 'recoveryDigest' in record ? record : productOutboxEvidence(record)
      if (current.state !== expected.state || digest(current.recovery) !== expected.recoveryDigest || digest(current.receipt) !== expected.receiptDigest)
        throw new Error('OUTBOX_RECORD_CHANGED')
      return this.#archive(current)
    })
  }

  async #archive(current: ProductOutboxRecord): Promise<ProductOutboxRecord> {
    if (current.state !== 'decided' && !isConfirmedAbsent(current))
      throw new Error('OUTBOX_NOT_RECONCILED')
    const { mergedCommandIds: _, ...original } = current
    const archived = recordSchema.parse({ ...original, envelope: null, recovery: null })
    const name = recordName(current.owner, current.commandId)
    await this.#write(archived)
    await unlink(join(this.directory, name))
    await syncStorageDirectory(this.directory)
    return archived
  }

  #update(record: ProductOutboxRecord, update: (current: ProductOutboxRecord) => ProductOutboxRecord): Promise<ProductOutboxRecord> {
    return this.#serial(async () => {
      const current = await this.#read(record.owner, record.commandId)
      if (!current || current.fingerprint !== record.fingerprint)
        throw new Error('OUTBOX_RECORD_CHANGED')
      const updated = update(current)
      if (updated === current || (!current.envelope && !current.recovery && updated.state !== 'decided'))
        return current
      const next = recordSchema.parse(updated)
      await this.#write(next)
      return next
    })
  }

  async #read(owner: ProductOutboxOwner, commandId: string): Promise<ProductOutboxRecord | null> {
    const name = recordName(owner, commandId)
    const raw = await readStorageJson(join(this.directory, name), maxRecordBytes) ?? await readStorageJson(join(this.directory, 'archive', name), maxRecordBytes)
    if (raw === null)
      return null
    const record = recordSchema.parse(raw)
    if (digest(record.owner) !== digest(owner) || record.commandId !== commandId)
      throw new Error('OUTBOX_IDENTITY_CHANGED')
    validateRecord(record)
    return record
  }

  async #write(record: ProductOutboxRecord): Promise<void> {
    validateRecord(record)
    if (Buffer.byteLength(JSON.stringify(record)) > maxRecordBytes)
      throw new Error('OUTBOX_INPUT_TOO_LARGE')
    const directory = record.envelope || record.recovery ? this.directory : join(this.directory, 'archive')
    await writeStorageJson(join(directory, recordName(record.owner, record.commandId)), record)
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(operation, operation)
    this.#tail = next
    return next
  }
}

interface SubmissionDraft { draftId: string, revision?: string }
function submissionDraft(method: string, intent: unknown): SubmissionDraft | undefined {
  if (isDraftSubmissionMethod(method) && intent && typeof intent === 'object' && 'draftId' in intent && typeof intent.draftId === 'string')
    return { draftId: intent.draftId, revision: productRevisionSchema.safeParse('expectedRevision' in intent ? intent.expectedRevision : null).data }
}

export function isConfirmedAbsent(record: ProductOutboxRecord): boolean {
  return record.state === 'not_accepted' && record.absenceCheckSafe === true
}

export function isProductOutboxOwner(owner: ProductOutboxOwner, identity: ProductOutboxOwner): boolean {
  return owner.serviceId === identity.serviceId && owner.profileId === identity.profileId && owner.dataGeneration === identity.dataGeneration && owner.deviceId === identity.deviceId
}

function validateRecord(record: ProductOutboxRecord): void {
  if (!record.envelope && (record.state === 'prepared' || record.state === 'uncertain'))
    throw new Error('OUTBOX_INPUT_MISSING')
  if (record.envelope && (record.envelope.commandId !== record.commandId || record.envelope.dataGeneration !== record.owner.dataGeneration
    || digest({ method: record.method, dataGeneration: record.envelope.dataGeneration, commandId: record.commandId, intent: record.envelope.intent }) !== record.fingerprint)) {
    throw new Error('OUTBOX_INTENT_CHANGED')
  }
  if (record.receipt && (record.receipt.commandId !== record.commandId || record.receipt.dataGeneration !== record.owner.dataGeneration || record.receipt.method !== record.method))
    throw new Error('OUTBOX_RECEIPT_MISMATCH')
}
function recordName(owner: ProductOutboxOwner, commandId: string): string {
  return `${digest({ ...owner, commandId })}.json`
}
export function productRecoveryDigest(value: unknown): string {
  return digest(value)
}
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, canonical(entry)]))
  return value
}

export function productOutboxRecordId(record: Pick<ProductOutboxRecord, 'owner' | 'commandId'>): string {
  return digest({ owner: record.owner, commandId: record.commandId })
}
