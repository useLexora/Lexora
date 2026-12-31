import type { AgentSession, CompactionResult } from '@earendil-works/pi-coding-agent'
import type { RunRecord } from '../../../storage/runRecord'
import type { BuddyInputReferenceV1 } from '../../context/BuddyInputReference'
import type { BuddySessionBlueprint, BuddySessionIdentity } from '../../sessions/BuddySessionBlueprint'
import type { ReusableBuddySession } from '../../sessions/ReusableBuddySession'
import type { BuddyConversationTreeCursor } from '../../sessions/tree/BuddyConversationTree'
import type { ExecutionSettled } from '../ActiveRunRegistry'
import type { ExecutionContinuationPort } from '../ExecutionContinuationPort'
import type { PiTurnExecutorOptions } from '../PiTurnExecutor'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MutationCoordinator } from '../../../changes/MutationCoordinator'
import { BuddySessionRegistry } from '../../sessions/BuddySessionRegistry'
import { createReusableBuddySession } from '../../sessions/createReusableBuddySession'
import { ActiveRunRegistry, CANCEL_FALLBACK_TIMEOUT_MS } from '../ActiveRunRegistry'
import { PiTurnExecutor } from '../PiTurnExecutor'

const identity: BuddySessionIdentity = {
  conversationId: 'conversation-1',
  branchId: 'branch-1',
  canonicalRoot: '/workspace',
  scratchRoot: '/scratch',
  approvalPolicy: 'policy',
  executionProfile: 'workspace_write',
  sessionMode: 'interactive',
  spaceId: null,
  grantRevision: 'grants-1',
  resourceRevision: 'resources-1',
}

const modelStub = { id: 'model-1', provider: 'provider-1' }

const blueprint = {
  approvalPolicy: identity.approvalPolicy,
  branchId: identity.branchId,
  canonicalRoot: identity.canonicalRoot,
  conversationId: identity.conversationId,
  executionProfile: identity.executionProfile,
  grantRevision: identity.grantRevision,
  grants: [],
  resources: { revision: identity.resourceRevision },
  scratchRoot: identity.scratchRoot,
  sessionMode: identity.sessionMode,
  space: null,
} as unknown as BuddySessionBlueprint

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  vi.restoreAllMocks()
})

describe('active run cancellation fallback', () => {
  it('arms one independent 5s timer on first cancel, reclaims once and still waits for real completion', async () => {
    vi.useFakeTimers()
    expect(CANCEL_FALLBACK_TIMEOUT_MS).toBe(5_000)
    const registry = new ActiveRunRegistry()
    cleanups.push(() => registry.dispose())
    const reclaim = vi.fn()
    const abort = vi.fn(() => new Promise<void>(() => {}))
    const gate = Promise.withResolvers<RunRecord>()
    const settled: ExecutionSettled[] = []
    registry.onDidSettle(event => settled.push(event))

    const handle = registry.start({
      identity,
      runId: 'run-1',
      execute: async (context) => {
        context.activateSession({ abort, abortCompaction: vi.fn(), reclaim })
        return gate.promise
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    let cancelledCount = 0
    const cancels = [
      registry.cancel('run-1').then(() => { cancelledCount++ }),
      registry.cancel('run-1').then(() => { cancelledCount++ }),
    ]
    await vi.advanceTimersByTimeAsync(2_000)
    cancels.push(registry.cancel('run-1').then(() => {
      cancelledCount++
    }))
    await vi.advanceTimersByTimeAsync(2_999)

    expect(reclaim).not.toHaveBeenCalled()
    expect(cancelledCount).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(reclaim).toHaveBeenCalledTimes(1)
    // Fallback reclaims the session, but cancel must not return before real execution completion.
    expect(cancelledCount).toBe(0)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(reclaim).toHaveBeenCalledTimes(1)

    gate.resolve({ id: 'run-1', status: 'cancelled' } as RunRecord)
    await expect(handle.completion).resolves.toMatchObject({ id: 'run-1' })
    await Promise.all(cancels)
    expect(cancelledCount).toBe(3)
    // Fallback alone does not mark cleanup degraded when reclamation and completion succeed.
    expect(settled).toEqual([expect.objectContaining({ runId: 'run-1', cleanup: 'completed' })])
  })

  it('clears the timer when completion settles before a hung abort returns', async () => {
    vi.useFakeTimers()
    const registry = new ActiveRunRegistry()
    cleanups.push(() => registry.dispose())
    const reclaim = vi.fn()
    const settled: ExecutionSettled[] = []
    registry.onDidSettle(event => settled.push(event))

    const handle = registry.start({
      identity,
      runId: 'run-1',
      execute: async (context) => {
        context.activateSession({
          abort: () => new Promise<void>(() => {}),
          abortCompaction: vi.fn(),
          reclaim,
        })
        return { id: 'run-1', status: 'cancelled' } as RunRecord
      },
    })
    const cancelling = registry.cancel('run-1')
    await expect(handle.completion).resolves.toMatchObject({ id: 'run-1' })
    await expect(cancelling).resolves.toBe(true)

    await vi.advanceTimersByTimeAsync(20_000)
    expect(reclaim).not.toHaveBeenCalled()
    expect(settled).toEqual([expect.objectContaining({ runId: 'run-1', cleanup: 'completed' })])
  })

  it('clears the fallback timer once the run settles so a later run on the same session is untouched', async () => {
    vi.useFakeTimers()
    const registry = new ActiveRunRegistry()
    cleanups.push(() => registry.dispose())
    const reclaimA = vi.fn()
    const reclaimB = vi.fn()
    const gateA = Promise.withResolvers<RunRecord>()
    const gateB = Promise.withResolvers<RunRecord>()

    const a = registry.start({
      identity,
      runId: 'run-a',
      execute: async (context) => {
        context.activateSession({ abort: async () => {}, abortCompaction: vi.fn(), reclaim: reclaimA })
        return gateA.promise
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    const cancelling = registry.cancel('run-a')
    await vi.advanceTimersByTimeAsync(1_000)
    gateA.resolve({ id: 'run-a', status: 'cancelled' } as RunRecord)
    await expect(a.completion).resolves.toMatchObject({ id: 'run-a' })
    await expect(cancelling).resolves.toBe(true)

    const b = registry.start({
      identity,
      runId: 'run-b',
      execute: async (context) => {
        context.activateSession({ abort: async () => {}, abortCompaction: vi.fn(), reclaim: reclaimB })
        return gateB.promise
      },
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reclaimA).not.toHaveBeenCalled()
    expect(reclaimB).not.toHaveBeenCalled()
    expect(registry.hasActiveExecution(identity.conversationId)).toBe(true)

    gateB.resolve({ id: 'run-b', status: 'completed' } as RunRecord)
    await b.completion
  })

  it('reclaims a session that activates after fallback and leaves concurrent runs alone', async () => {
    vi.useFakeTimers()
    const registry = new ActiveRunRegistry()
    cleanups.push(() => registry.dispose())
    const activateLate = Promise.withResolvers<void>()
    const reclaimLate = vi.fn()
    const reclaimOther = vi.fn()
    const otherAbort = vi.fn(async () => {})
    const otherGate = Promise.withResolvers<RunRecord>()
    const otherIdentity = { ...identity, conversationId: 'conversation-2' }

    const late = registry.start({
      identity,
      runId: 'run-late',
      execute: async (context) => {
        await activateLate.promise
        context.activateSession({ abort: () => new Promise<void>(() => {}), abortCompaction: vi.fn(), reclaim: reclaimLate })
        return { id: 'run-late', status: 'cancelled' } as RunRecord
      },
    })
    const other = registry.start({
      identity: otherIdentity,
      runId: 'run-other',
      execute: async (context) => {
        context.activateSession({ abort: otherAbort, abortCompaction: vi.fn(), reclaim: reclaimOther })
        return otherGate.promise
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    const cancelling = registry.cancel('run-late')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reclaimLate).not.toHaveBeenCalled()

    activateLate.resolve()
    await expect(late.completion).resolves.toMatchObject({ id: 'run-late', status: 'cancelled' })
    await expect(cancelling).resolves.toBe(true)
    expect(reclaimLate).toHaveBeenCalledTimes(1)
    expect(reclaimOther).not.toHaveBeenCalled()
    expect(otherAbort).not.toHaveBeenCalled()
    expect(registry.hasActiveExecution(otherIdentity.conversationId)).toBe(true)

    otherGate.resolve({ id: 'run-other', status: 'completed' } as RunRecord)
    await other.completion
  })
})

describe('session stop fallback integration', () => {
  it('recycles a wedged SDK session after 5s and still waits for unconfirmed external tool leases', async () => {
    vi.useFakeTimers()
    const mutations = new MutationCoordinator()
    const lease = await mutations.acquire({
      runId: 'run-1',
      invocationId: 'invocation-1',
      claims: [{ kind: 'host' }],
      lifetime: 'external',
      signal: new AbortController().signal,
    })

    const wedged = createSessionFixture({ promptMode: 'manual', idleHangs: true, abortHangs: true })
    const stack = createStack(() => wedged.binding)
    cleanups.push(stack.dispose)

    const closeOutcomes: string[] = []
    let runSettled = false
    let cancelSettled = false
    const handle = stack.launch('run-1', createContinuation('run-1', mutations, (outcome) => {
      closeOutcomes.push(outcome.status)
    }))
    void handle.completion.then(() => {
      runSettled = true
    })
    await wedged.promptStarted

    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBe(wedged.reusable)
    const cancelling = stack.activeRuns.cancel('run-1')
    void cancelling.then(() => {
      cancelSettled = true
    })

    await vi.advanceTimersByTimeAsync(4_999)
    expect(wedged.dispose).not.toHaveBeenCalled()
    expect(closeOutcomes).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(wedged.dispose).toHaveBeenCalledTimes(1)
    expect(wedged.shutdown).toHaveBeenCalledWith('invalidate')
    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBeNull()
    expect(closeOutcomes).toEqual(['cancelled'])
    expect(runSettled).toBe(false)
    expect(cancelSettled).toBe(false)
    expect(mutations.getRunState('run-1')).toMatchObject({ active: 1, pending: 0 })

    await vi.advanceTimersByTimeAsync(30_000)
    expect(runSettled).toBe(false)
    expect(cancelSettled).toBe(false)
    expect(mutations.getRunState('run-1')).toMatchObject({ active: 1, pending: 0 })
    expect(wedged.dispose).toHaveBeenCalledTimes(1)

    // Only real lease settlement lets finalization complete.
    await lease.release()
    await expect(handle.completion).resolves.toMatchObject({ id: 'run-1', status: 'cancelled' })
    await expect(cancelling).resolves.toBe(true)
    expect(mutations.getRunState('run-1')).toEqual({ active: 0, pending: 0, hazards: [] })
    expect(wedged.treeFinish).toHaveBeenCalledTimes(1)
    expect(wedged.runContext.current).toBeNull()
    expect(stack.activeRuns.hasActiveExecution(identity.conversationId)).toBe(false)
    expect(stack.activeRuns.hasDegradedCleanup(identity.conversationId)).toBe(false)
  })

  it('keeps real shutdown failure degraded so failed reclamation is not reported clean', async () => {
    vi.useFakeTimers()
    const mutations = new MutationCoordinator()
    const wedged = createSessionFixture({
      promptMode: 'manual',
      idleHangs: true,
      abortHangs: true,
      shutdownError: new Error('session shutdown failed'),
    })
    const stack = createStack(() => wedged.binding)
    cleanups.push(stack.dispose)

    const closeGate = Promise.withResolvers<void>()
    const handle = stack.launch('run-1', createContinuation('run-1', mutations, async () => {
      await closeGate.promise
    }))
    await wedged.promptStarted
    void stack.activeRuns.cancel('run-1')
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(wedged.shutdown).toHaveBeenCalledWith('invalidate')
    expect(stack.sessions.snapshot()).toEqual([
      expect.objectContaining({ status: 'disposed', cleanup: 'failed' }),
    ])

    closeGate.resolve()
    await expect(handle.completion).resolves.toMatchObject({ id: 'run-1', status: 'cancelled' })
    expect(stack.activeRuns.hasDegradedCleanup(identity.conversationId)).toBe(true)
  })

  it('lets the next turn use a fresh session and ignores late completion of the wedged prompt', async () => {
    vi.useFakeTimers()
    const mutations = new MutationCoordinator()
    const first = createSessionFixture({ promptMode: 'manual', idleHangs: true, abortHangs: true })
    const second = createSessionFixture({ promptMode: 'manual' })
    let creations = 0
    const stack = createStack(() => {
      creations++
      return creations === 1 ? first.binding : second.binding
    })
    cleanups.push(stack.dispose)

    const handle1 = stack.launch('run-1', createContinuation('run-1', mutations))
    await first.promptStarted
    const cancelling = stack.activeRuns.cancel('run-1')
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(handle1.completion).resolves.toMatchObject({ id: 'run-1', status: 'cancelled' })
    await expect(cancelling).resolves.toBe(true)
    expect(first.dispose).toHaveBeenCalledTimes(1)

    const handle2 = stack.launch('run-2', createContinuation('run-2', mutations))
    await second.promptStarted
    expect(creations).toBe(2)
    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBe(second.reusable)

    // The old prompt resolves after the next turn has already started on another session.
    first.releasePrompt()
    await vi.advanceTimersByTimeAsync(20_000)

    expect(second.dispose).not.toHaveBeenCalled()
    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBe(second.reusable)
    expect(stack.activeRuns.hasActiveExecution(identity.conversationId)).toBe(true)

    second.releasePrompt()
    await expect(handle2.completion).resolves.toMatchObject({ id: 'run-2', status: 'completed' })
    expect(second.treeFinish).toHaveBeenCalledTimes(1)
    expect(second.runContext.current).toBeNull()
    expect(stack.activeRuns.hasDegradedCleanup(identity.conversationId)).toBe(false)
  })

  it('does not recycle or degrade sessions that stop normally before 5s', async () => {
    vi.useFakeTimers()
    const mutations = new MutationCoordinator()
    const healthy = createSessionFixture({ promptMode: 'until-abort' })
    const stack = createStack(() => healthy.binding)
    cleanups.push(stack.dispose)

    const handle = stack.launch('run-1', createContinuation('run-1', mutations))
    await healthy.promptStarted
    await expect(stack.activeRuns.cancel('run-1')).resolves.toBe(true)
    await expect(handle.completion).resolves.toMatchObject({ id: 'run-1', status: 'cancelled' })
    expect(healthy.dispose).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(20_000)
    expect(healthy.dispose).not.toHaveBeenCalled()
    expect(healthy.shutdown).not.toHaveBeenCalled()
    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBe(healthy.reusable)
    expect(stack.activeRuns.hasDegradedCleanup(identity.conversationId)).toBe(false)
  })

  it('reclaims a compacting session when compaction hangs after cancel', async () => {
    vi.useFakeTimers()
    const wedged = createSessionFixture({ compactMode: 'manual' })
    vi.spyOn(wedged.reusable, 'canCompact').mockReturnValue(true)
    const stack = createStack(() => wedged.binding)
    cleanups.push(stack.dispose)

    const handle = stack.activeRuns.start({
      identity,
      runId: 'compact-run',
      execute: execution => stack.sessions.withConversationRun(identity, 'compact-run', execution.signal, async () => {
        const outcome = await stack.executor.executeCompaction({
          identity,
          input: { runId: 'compact-run', session: blueprint },
          markCleanupDegraded: execution.markCleanupDegraded,
          onSessionActivated: execution.activateSession,
          run: runRecord('compact-run'),
          signal: execution.signal,
          timestamp: () => new Date().toISOString(),
        })
        return { id: 'compact-run', status: outcome.status } as RunRecord
      }),
    })
    await wedged.compactStarted
    const cancelling = stack.activeRuns.cancel('compact-run')
    await vi.advanceTimersByTimeAsync(5_000)

    await expect(cancelling).resolves.toBe(true)
    // Direct executor calls propagate cancellation to BuddyAgentRunner as AbortError.
    await expect(handle.completion).rejects.toMatchObject({ name: 'AbortError' })
    expect(wedged.dispose).toHaveBeenCalledTimes(1)
    expect(stack.sessions.getReady(identity.conversationId, identity.branchId)).toBeNull()
  })
})

describe('exact-session reclamation', () => {
  it('never touches a replacement session or a different active run and does not block release on hung shutdown', async () => {
    const registry = new BuddySessionRegistry<ReusableBuddySession>()
    cleanups.push(() => registry.dispose())
    const first = createSessionFixture({ shutdownHangs: true })
    const replacement = createSessionFixture()

    await registry.getOrCreate(identity, '/sessions/one.jsonl', async () => ({
      piSessionFile: '/sessions/one.jsonl',
      session: first.reusable,
    }))

    await expect(registry.reclaimSession(identity, replacement.reusable, 'run-A')).resolves.toBeUndefined()
    expect(first.shutdown).not.toHaveBeenCalled()

    const runA = registry.withConversationRun(identity, 'run-A', undefined, async () => {
      await registry.reclaimSession(identity, first.reusable, 'other-run')
      expect(first.shutdown).not.toHaveBeenCalled()
      void registry.reclaimSession(identity, first.reusable, 'run-A')
      return 'finished-without-shutdown'
    })
    await expect(runA).resolves.toBe('finished-without-shutdown')
    expect(first.shutdown).toHaveBeenCalledTimes(1)
    expect(registry.getReady(identity.conversationId, identity.branchId)).toBeNull()

    const next = await registry.withConversationRun(identity, 'run-B', undefined, async () => {
      const binding = await registry.getOrCreate(identity, '/sessions/one.jsonl', async () => ({
        piSessionFile: '/sessions/one.jsonl',
        session: replacement.reusable,
      }))
      return binding.session
    })
    expect(next).toBe(replacement.reusable)
    expect(replacement.shutdown).not.toHaveBeenCalled()
  })

  it('records failed background shutdown without rejecting the reclamation request', async () => {
    const registry = new BuddySessionRegistry<ReusableBuddySession>()
    cleanups.push(() => registry.dispose())
    const session = createSessionFixture({ shutdownError: new Error('shutdown unavailable') })

    await registry.getOrCreate(identity, '/sessions/one.jsonl', async () => ({
      piSessionFile: '/sessions/one.jsonl',
      session: session.reusable,
    }))
    await expect(registry.reclaimSession(identity, session.reusable)).resolves.toBeUndefined()
    expect(registry.snapshot()).toEqual([
      expect.objectContaining({ status: 'disposed', cleanup: 'failed' }),
    ])
  })
})

describe('createReusableBuddySession reclaim', () => {
  it('resolves in-flight abort/waitForIdle and closes turn state after SDK dispose', async () => {
    const sdk = createSessionFixture({ idleHangs: true, abortHangs: true })
    const aborting = sdk.reusable.abort()
    let abortSettled = false
    void aborting.then(() => {
      abortSettled = true
    })
    await Promise.resolve()
    expect(abortSettled).toBe(false)

    sdk.reusable.reclaim?.()
    sdk.reusable.reclaim?.()
    await expect(aborting).resolves.toBeUndefined()
    expect(sdk.dispose).toHaveBeenCalledTimes(1)
    await expect(sdk.reusable.waitForIdle()).resolves.toBeUndefined()
    await expect(sdk.reusable.finishTurn()).resolves.toBeUndefined()
    expect(sdk.treeFinish).toHaveBeenCalledTimes(1)
    await expect(sdk.reusable.prompt('after reclaim')).rejects.toMatchObject({ name: 'AbortError' })
  })
})

function createContinuation(
  runId: string,
  mutations: MutationCoordinator,
  onPrepareClose?: (outcome: { status: string }) => void | Promise<void>,
): ExecutionContinuationPort {
  return {
    bindInputs: () => () => {},
    acceptInput: deliver => deliver(),
    followUp: async () => false,
    readPending: async () => ({ revision: 0, shouldResume: false, messages: [] }),
    acceptInContext: async () => {},
    waitForChange: async () => {},
    prepareClose: async ({ outcome }) => {
      await onPrepareClose?.(outcome)
      await mutations.waitForRun(runId)
      return { kind: 'sealed', closingGeneration: 0 }
    },
  }
}

function runRecord(runId: string): RunRecord {
  return {
    id: runId,
    conversationId: identity.conversationId,
    branchId: identity.branchId,
    piSessionFile: '/sessions/one.jsonl',
    model: 'model-1',
    provider: 'provider-1',
    contextWindow: 128_000,
    maxTokens: 8_192,
    generation: 0,
  } as unknown as RunRecord
}

function createSessionFixture(options: {
  promptMode?: 'auto' | 'manual' | 'until-abort'
  idleHangs?: boolean
  abortHangs?: boolean
  compactMode?: 'auto' | 'manual'
  shutdownHangs?: boolean
  shutdownError?: Error
} = {}) {
  const promptMode = options.promptMode ?? 'auto'
  const dispose = vi.fn()
  const promptStarted = Promise.withResolvers<void>()
  const compactStarted = Promise.withResolvers<void>()
  const promptGate = Promise.withResolvers<void>()
  let releasePromptOnAbort: (() => void) | undefined
  const listeners = new Set<() => void>()
  const shutdownGate = Promise.withResolvers<void>()
  const shutdown = vi.fn(async () => {
    if (options.shutdownError)
      throw options.shutdownError
    if (options.shutdownHangs)
      await shutdownGate.promise
  })
  const treeFinish = vi.fn()
  const runContext = { current: null }

  const session = {
    abort: vi.fn(async () => {
      releasePromptOnAbort?.()
      if (options.abortHangs)
        await new Promise<void>(() => {})
    }),
    abortCompaction: vi.fn(),
    agent: {
      clearFollowUpQueue: vi.fn(),
      clearSteeringQueue: vi.fn(),
      convertToLlm: vi.fn(async (messages: unknown) => messages),
      hasQueuedMessages: () => false,
      state: { isStreaming: false, model: modelStub },
      streamFunction: vi.fn(),
    },
    compact: vi.fn(() => {
      compactStarted.resolve()
      return options.compactMode === 'manual'
        ? new Promise<CompactionResult>(() => {})
        : Promise.resolve({} as CompactionResult)
    }),
    dispose,
    getToolDefinition: vi.fn(),
    isIdle: true,
    isRetrying: false,
    isStreaming: false,
    messages: [],
    model: modelStub,
    prompt: vi.fn(() => {
      promptStarted.resolve()
      if (promptMode === 'manual')
        return promptGate.promise
      if (promptMode === 'until-abort') {
        return new Promise<void>((resolve) => {
          releasePromptOnAbort = resolve
        })
      }
      return Promise.resolve()
    }),
    sessionManager: SessionManager.inMemory('/workspace'),
    setCacheWarmingMode: vi.fn(),
    setModel: vi.fn(async () => {}),
    setThinkingLevel: vi.fn(),
    settingsManager: {
      applyOverrides: vi.fn(),
      getCacheWarmingMode: () => 'off',
      getCompactionSettings: () => ({ enabled: true, keepRecentTokens: 1, reserveTokens: 1_000 }),
    },
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }),
    waitForIdle: vi.fn(() => options.idleHangs ? new Promise<void>(() => {}) : Promise.resolve()),
  }

  const reusable = createReusableBuddySession({
    assertModelAccess: async () => modelStub as never,
    inputReferences: { pending: null },
    materializeInput: async () => [],
    runContext,
    session: session as unknown as AgentSession,
    shutdown,
    tree: {
      begin: async () => {},
      finish: treeFinish,
    } as unknown as BuddyConversationTreeCursor,
  })

  return {
    reusable,
    binding: { session: reusable, piSessionFile: '/sessions/one.jsonl' },
    dispose,
    shutdown,
    treeFinish,
    runContext,
    promptStarted: promptStarted.promise,
    compactStarted: compactStarted.promise,
    releasePrompt: () => promptGate.resolve(),
  }
}

function createStack(factorySession: () => { session: ReusableBuddySession, piSessionFile: string }) {
  const sessions = new BuddySessionRegistry<ReusableBuddySession>()
  const activeRuns = new ActiveRunRegistry()
  const piEvents = {
    createTurn: () => ({
      outcome: { failureCode: undefined, failureMessage: undefined },
      flush: async () => {},
      settle: async () => ({ eventError: null, writerError: null }),
      subscribe: () => () => {},
      projectToolExecutionPhase: () => {},
      projectToolExecutionAuthorized: async () => {},
      projectToolExecutionDenied: async () => {},
    }),
    createCompaction: () => ({
      flush: async () => {},
      settle: async () => ({ eventError: null, writerError: null }),
      subscribe: () => () => {},
      recordCompactionResult: async () => {},
    }),
  } as unknown as PiTurnExecutorOptions['piEvents']
  const executor = new PiTurnExecutor({
    eventLog: { appendBatch: async () => {} } as unknown as PiTurnExecutorOptions['eventLog'],
    piEvents,
    continuity: {
      bindSession: () => true,
      clearForRun: () => {},
    } as unknown as PiTurnExecutorOptions['continuity'],
    sessionFactory: async () => factorySession(),
    sessions,
  })

  const cleanupsForStack: Array<() => Promise<void>> = []

  return {
    sessions,
    activeRuns,
    executor,
    launch(runId: string, continuation: ExecutionContinuationPort) {
      return activeRuns.start({
        identity,
        runId,
        execute: execution => sessions.withConversationRun(
          identity,
          runId,
          execution.signal,
          async () => {
            const outcome = await executor.executeTurn({
              continuation,
              identity,
              input: {
                runId,
                session: blueprint,
                userInput: { messageId: `message-${runId}`, prompt: 'Hello', images: [] } as unknown as BuddyInputReferenceV1,
              },
              markCleanupDegraded: execution.markCleanupDegraded,
              onSessionActivated: execution.activateSession,
              onSessionStartupTimeout: () => execution.requestCancellation('AUTOMATION_RUN_TIMEOUT'),
              run: runRecord(runId),
              signal: execution.signal,
              timestamp: () => new Date().toISOString(),
            })
            return { id: runId, status: outcome.status } as RunRecord
          },
          (result) => {
            if (result.cleanup === 'degraded')
              execution.markCleanupDegraded()
          },
        ),
      })
    },
    async dispose() {
      cleanupsForStack.length = 0
      activeRuns.stopAccepting()
      await sessions.dispose().catch(() => {})
    },
  }
}
