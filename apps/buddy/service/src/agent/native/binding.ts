import type { ProviderBinding } from '../../providers/nativeCatalog'
import type { SessionCursorWrite, SessionTreeBinding } from '../../storage/sessionTreeRepository'
import type { ToolBinding } from '../extensions/toolBinding'
import type { SummaryBinding } from './compaction'
import type { WarmingBinding } from './warming'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'

export type PersistEntries = (entries: string, expectedCount: number, write?: SessionCursorWrite | 'record') => void

interface JournalDriver {
  readonly active: boolean
  readonly aborted: boolean
  readonly settling: boolean
  readonly attempt: number
  overflow: boolean
  compactionTrigger: (
    model: string,
    provider: string,
    window: number,
    maxOutput: number,
    reserve: number,
    recovery: boolean,
  ) => { reason: 'threshold' | 'overflow', omit?: string } | null
  summaryPlan: (reserve: number, keep: number) => string | null
  projectedTokens: () => number
  step: (event: string, value?: number) => string
  abort: () => void
  resetRetries: () => void
  close: () => void
  replace: (options: string) => void
  call: (operation: string, input?: string, persist?: PersistEntries, single?: boolean) => string
}

interface SessionBinding extends ProviderBinding, ToolBinding, SessionTreeBinding, WarmingBinding, SummaryBinding {
  NativeArguments: new (schema: string) => { validate: (name: string, args: string) => string }
  retryableError: (message: string) => boolean
  convertHistory: (messages: string) => string
  estimateTokens: (message: string) => number
  prepareSummary: (entries: string, settings: string) => string | null
  NativeEngine: import('./engine').NativeEngineConstructor
  NativeJournal: new (options: string, external: boolean, stored?: Uint8Array) => JournalDriver
}

// Resolve lazily so loading extensions or discovering providers needs no session.
export function loadBinding(): SessionBinding {
  const path = process.env.LEXORA_BUDDY_SESSION
  if (!path)
    throw new Error('Missing Buddy native session binding')
  const absolute = resolve(path)
  return createRequire(absolute)(absolute)
}

export class NativeJournal {
  readonly driver: JournalDriver

  readonly #persist?: PersistEntries
  readonly #persistOne?: PersistEntries

  constructor(options: string, persist?: PersistEntries, stored?: Uint8Array) {
    this.#persist = persist
    if (persist)
      this.#persistOne = (entries, count) => persist(entries, count, 'record')
    this.driver = new (loadBinding().NativeJournal)(options, !!persist, stored)
  }

  replace(options: string) {
    this.driver.replace(options)
  }

  call(operation: string, input?: string, cursor?: SessionCursorWrite) {
    const persist = this.#persist
    if (!cursor) {
      const single = operation === 'append' || operation === 'durable' || operation === 'summary'
      return this.driver.call(operation, input, single ? this.#persistOne : persist, single && !!persist)
    }
    if (!persist || operation !== 'appendBatch')
      throw new Error('Public cursors require a stored checkpoint batch')
    return this.driver.call(operation, input, (entries, count) => persist(entries, count, cursor))
  }
}
