import type { TSchema } from 'typebox'
import type { ToolExecutionPhase, ToolExecutionTiming } from '../../../../shared/runs/toolExecutionPhase'
import type { BuddyToolClassification, BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { ChangeCaptureService, ChangeInvocationHandle, ChangeInvocationInput } from '../../changes/ChangeCaptureService'
import type { MutationClaim, MutationCoordination, MutationCoordinator, MutationLease } from '../../changes/MutationCoordinator'
import type { MutationRecoveryService } from '../../changes/MutationRecoveryService'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { ToolAuthorizationService, ToolExecutionPermit } from '../../permissions/ToolAuthorizationService'
import type { LinuxMutationResult } from '../../spaces/linuxFileMutation'
import type { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import type { ToolCallEvent, ToolDefinition } from '../contracts/session'
import type { BuddyExtensionRunContext } from './BuddyExtensionRunContext'
import { randomUUID } from 'node:crypto'
import { resolveFilePath } from '../../../../platform/filesystem/resolveFilePath'
import { linuxWorkspaceKey } from '../../../../shared/spaces/linuxWorkspace'
import { isToolClassificationFailure } from '../../approvals/toolClassification'
import { linuxFileScope } from '../../changes/linuxFileChange'
import { readToolCallBlockReason } from '../../permissions/permissionContract'
import { ShellCommandDeadline } from '../../sandbox/ShellCommandDeadline'
import { observeLinuxMutation } from '../../spaces/linuxFileMutation'
import { linuxWorkspaceFailure } from '../../spaces/linuxWorkspaceFailure'
import { isShellToolName } from './piBuiltinTools'
import { ToolBatchError } from './toolBatchError'

export type BuddyToolWrapper = <Parameters extends TSchema, Details>(tool: ToolDefinition<Parameters, Details>) => ToolDefinition<Parameters, Details>

export type BuddyMutationEffect
  = { kind: 'none' }
    | { kind: 'linux-file' }
    | { kind: 'paths', paths: readonly { path: string, mode: 'existing' | 'create' }[] }
    | { kind: 'workspace', ownedProcess?: boolean }
    | { kind: 'host', ownedProcess?: boolean }

interface MutationPlan {
  linuxTarget?: string
  claims: readonly MutationClaim[]
  coordination: MutationCoordination
  scope: ChangeInvocationInput['scope'] | null
  grants: readonly DirectoryGrant[]
  coverage: 'complete' | 'partial'
  ownedProcess: boolean
}

export interface MutationToolOptions {
  linuxWorkspace?: Pick<LinuxSessionWorkspace, 'binding' | 'environment'>
  conversationId: string
  cwd: string
  authorization: ToolAuthorizationService
  changes: Pick<ChangeCaptureService, 'beginInvocation' | 'finishInvocation' | 'markPartial'>
  mutations: MutationCoordinator
  mutationRecovery?: Pick<MutationRecoveryService, 'recheck'>
  getRunContext: () => BuddyExtensionRunContext | null
  getGrants: (run: BuddyExtensionRunContext, toolCallId: string) => readonly DirectoryGrant[]
  getWorkspaceGrants: (run: BuddyExtensionRunContext) => readonly DirectoryGrant[]
  classify: (event: ToolCallEvent, run: BuddyExtensionRunContext) => Promise<BuddyToolClassificationResult>
  mutationEffect?: (event: ToolCallEvent, classification: BuddyToolClassification) => BuddyMutationEffect | null
  workspaceMutationTools: readonly string[]
}

export function createMutationToolWrapper(options: MutationToolOptions): BuddyToolWrapper {
  return tool => ({
    ...tool,
    async execute(toolCallId, parameters, signal, onUpdate, context) {
      const run = options.getRunContext()
      if (!run)
        throw new ToolBatchError('RUN_CONTEXT_UNAVAILABLE')
      const deadline = isShellToolName(tool.name) || tool.name === 'lexora_host_shell' ? new ShellCommandDeadline((parameters as Record<string, unknown>).timeout) : undefined
      const executionSignal = AbortSignal.any([run.signal, ...signal ? [signal] : [], ...deadline ? [deadline.signal] : []])
      const event: ToolCallEvent = { type: 'tool_call', toolCallId, toolName: tool.name, input: parameters as Record<string, unknown>, signal: executionSignal }
      const phase = (phase: ToolExecutionPhase) => run.onToolExecutionPhase?.({ toolCallId, toolName: tool.name, phase })
      let outcome: ToolExecutionTiming['outcome']
      const failureOutcome = () => run.signal.aborted || signal?.aborted ? 'cancelled' : 'failed'
      const execute = async () => {
        try {
          const timeout = deadline?.startExecution()
          const result = await tool.execute(toolCallId, timeout === undefined ? parameters : { ...parameters, timeout }, executionSignal, onUpdate, context)
          outcome = executionSignal.aborted ? failureOutcome() : 'isError' in result && result.isError === true ? 'failed' : 'completed'
          return result
        }
        catch (error) {
          outcome = failureOutcome()
          throw error
        }
      }
      let permit = options.authorization.getExecutionPermit(event, run)
      try {
        while (true) {
          executionSignal.throwIfAborted()
          if (!permit || !options.authorization.isPermitCurrent(permit, run))
            permit = await authorize(event, run, options)
          deadline?.start()
          const plan = await resolveMutationPlan(event, run, permit, options)
          if (!plan) {
            if (!options.authorization.isPermitCurrent(permit, run))
              continue
            const validation = await permit.classification.validateBeforeExecution?.()
            if (validation)
              throw new Error(validation.reason)
            executionSignal.throwIfAborted()
            if (!options.authorization.isPermitCurrent(permit, run))
              continue
            run.onToolExecutionPhase?.({ toolCallId, toolName: tool.name, phase: 'executing', executionBasis: 'tool' })
            return await execute()
          }
          phase(plan.coordination === 'exclusive' ? 'resource' : 'preparing')
          if (deadline)
            deadline.waiting = true
          const lease = await options.mutations.acquire({ runId: run.runId, invocationId: randomUUID(), toolCall: { toolCallId, toolName: tool.name }, claims: plan.claims, linuxTarget: plan.linuxTarget, coordination: plan.coordination, lifetime: tool.name === 'write' || tool.name === 'edit' ? 'runtime' : 'external', captureBoundary: plan.scope?.kind === 'untracked', signal: executionSignal, onWait: waitingFor => run.onToolExecutionPhase?.({ toolCallId, toolName: tool.name, phase: 'resource', waitingFor }) })
          if (deadline)
            deadline.waiting = false
          phase('preparing')
          let handle: ChangeInvocationHandle | undefined
          let linuxResult: LinuxMutationResult | undefined
          let started = false
          let isError = true
          try {
            executionSignal.throwIfAborted()
            if (!await stillCurrent(plan, permit, event, run, options)) {
              permit = null
              continue
            }
            const validation = await permit.classification.validateBeforeExecution?.()
            if (validation)
              throw new Error(validation.reason)
            try {
              if (plan.scope?.kind === 'files')
                phase('capturing')
              handle = plan.scope
                ? await options.changes.beginInvocation({
                    conversationId: options.conversationId,
                    cwd: permit.classification.executionCwd ?? options.cwd,
                    grants: plan.grants,
                    invocationId: lease.invocationId,
                    runId: run.runId,
                    segmentId: lease.segmentId,
                    toolCallId,
                    toolName: tool.name,
                    scope: plan.scope,
                    coverage: plan.coverage,
                  })
                : undefined
            }
            catch { await markPartial(options, run.runId) }
            executionSignal.throwIfAborted()
            const finalValidation = await permit.classification.validateBeforeExecution?.()
            if (finalValidation)
              throw new Error(finalValidation.reason)
            if (!await stillCurrent(plan, permit, event, run, options)) {
              permit = null
              continue
            }
            executionSignal.throwIfAborted()
            started = true
            run.onToolExecutionPhase?.({ toolCallId, toolName: tool.name, phase: plan.ownedProcess ? 'preparing' : 'executing', ...plan.ownedProcess ? {} : { executionBasis: 'tool' as const } })
            const result = await options.mutations.withInvocation(lease, plan.scope?.kind === 'linux-file' && handle
              ? () => observeLinuxMutation(execute, (result) => { linuxResult = result })
              : execute)
            executionSignal.throwIfAborted()
            isError = 'isError' in result && result.isError === true
            return result
          }
          finally {
            if (started)
              deadline?.dispose()
            phase('cleaning')
            const settlement = started && plan.ownedProcess && options.mutations.getInvocationSettlement(lease.invocationId) === 'unknown' ? 'unknown' : 'released'
            try {
              if (handle) {
                try {
                  if (plan.scope?.kind === 'files' || plan.scope?.kind === 'linux-file')
                    phase('capturing')
                  await options.changes.finishInvocation(handle, { isError, started, settlement, hasConcurrentChanges: lease.hasConcurrentChanges, linuxResult })
                }
                catch { await markPartial(options, run.runId) }
              }
            }
            finally {
              await releaseMutation(lease, settlement, options, executionSignal)
            }
          }
        }
      }
      catch (error) {
        if (error instanceof ToolBatchError) {
          outcome = failureOutcome()
          throw error
        }
        outcome ??= failureOutcome()
        if (deadline?.signal.aborted && !run.signal.aborted && !signal?.aborted) {
          try {
            await run.onToolExecutionDenied?.({ toolCallId, toolName: tool.name, denialCode: deadline.errorCode })
          }
          catch (cause) {
            throw new ToolBatchError('TOOL_AUTHORIZATION_RECORD_FAILED', { cause })
          }
          throw deadline.signal.reason
        }
        const code = options.linuxWorkspace && linuxWorkspaceFailure(error)
        if (code)
          throw new Error(code, { cause: error })
        throw error
      }
      finally {
        deadline?.dispose()
        run.onToolExecutionPhase?.({ toolCallId, toolName: tool.name, phase: 'finished', outcome })
        options.authorization.releaseExecutionPermit(event, run)
      }
    },
  })
}

async function authorize(event: ToolCallEvent, run: BuddyExtensionRunContext, options: MutationToolOptions): Promise<ToolExecutionPermit> {
  let denial: string | null
  try {
    const classification = await options.classify(event, run)
    denial = isToolClassificationFailure(classification)
      ? classification.reason
      : await options.authorization.authorize(event, run, classification, { signal: event.signal })
  }
  catch (cause) {
    if (event.signal?.aborted || readToolCallBlockReason(cause))
      throw cause
    throw new ToolBatchError('TOOL_POLICY_FAILED', { cause })
  }
  if (denial)
    throw new Error(denial)
  const permit = options.authorization.getExecutionPermit(event, run)
  if (!permit)
    throw new ToolBatchError('TOOL_AUTHORIZATION_UNAVAILABLE')
  return permit
}

async function stillCurrent(plan: MutationPlan, permit: ToolExecutionPermit, event: ToolCallEvent, run: BuddyExtensionRunContext, options: MutationToolOptions): Promise<boolean> {
  if (!options.authorization.isPermitCurrent(permit, run))
    return false
  const current = await resolveMutationPlan(event, run, permit, options)
  return options.authorization.isPermitCurrent(permit, run) && JSON.stringify(current) === JSON.stringify(plan)
}

async function resolveMutationPlan(event: ToolCallEvent, run: BuddyExtensionRunContext, permit: ToolExecutionPermit, options: MutationToolOptions): Promise<MutationPlan | null> {
  const classification = permit.classification
  const effect = options.mutationEffect?.(event, classification) ?? defaultMutationEffect(event, classification, options)
  if (effect.kind === 'none')
    return null
  const linux = options.linuxWorkspace
  if ((linux && classification.executionTarget !== 'desktop') || effect.kind === 'linux-file') {
    if (!linux || effect.kind === 'paths')
      throw new Error('DIRECTORY_NOT_AUTHORIZED')
    const scope = effect.kind === 'linux-file' ? linuxFileScope(linux, 'path' in event.input ? event.input.path : undefined) : { kind: 'untracked' as const }
    return {
      linuxTarget: scope.kind === 'linux-file' ? scope.workspaceKey : linuxWorkspaceKey(linux.environment),
      claims: [],
      coordination: 'observe',
      scope,
      grants: [],
      coverage: 'complete',
      ownedProcess: effect.kind !== 'linux-file' && effect.ownedProcess === true,
    }
  }
  const grants = options.getGrants(run, event.toolCallId)
  if (effect.kind === 'paths') {
    if (!effect.paths.length)
      return null
    const resolutions = await Promise.all(effect.paths.map(path => resolveFilePath(path.path, path.mode, options.cwd)))
    if (resolutions.every(path => !path.isDirectory)) {
      return {
        claims: resolutions.map(path => ({ kind: 'file', canonicalPath: path.canonicalPath })),
        coordination: 'exclusive',
        scope: { kind: 'files', paths: resolutions.map(path => path.canonicalPath) },
        grants,
        coverage: 'complete',
        ownedProcess: false,
      }
    }
    return {
      claims: resolutions.map(path => ({ kind: path.isDirectory ? 'tree' : 'file', canonicalPath: path.canonicalPath })),
      coordination: 'exclusive',
      scope: { kind: 'untracked' },
      grants,
      coverage: 'complete',
      ownedProcess: false,
    }
  }

  const host = effect.kind === 'host' || permit.executionProfile === 'full_access' || event.toolName === 'lexora_host_shell'
  const readOnly = !host && (permit.executionProfile === 'read_only' || classification.shellReadOnly === true)
  const workspace = host || readOnly ? [] : options.getWorkspaceGrants(run)
  for (const grant of workspace) {
    const current = await resolveFilePath(grant.canonicalRoot, 'existing')
    if (!current.isDirectory || current.canonicalPath !== grant.canonicalRoot)
      throw new Error('DIRECTORY_GRANT_CHANGED')
  }
  return {
    claims: host ? [{ kind: 'host' }] : workspace.map(grant => ({ kind: 'tree', canonicalPath: grant.canonicalRoot })),
    coordination: 'observe',
    scope: readOnly ? null : { kind: 'untracked' },
    grants: workspace,
    coverage: 'complete',
    ownedProcess: effect.ownedProcess === true,
  }
}

function defaultMutationEffect(event: ToolCallEvent, classification: BuddyToolClassification, options: MutationToolOptions): BuddyMutationEffect {
  if (event.toolName === 'lexora_authorize_directory')
    return { kind: 'none' }
  if (event.toolName === 'write' || event.toolName === 'edit') {
    const path = (event.input as { path?: unknown }).path
    if (typeof path !== 'string')
      throw new Error('VALIDATION_FAILED')
    return { kind: 'paths', paths: [{ path, mode: event.toolName === 'edit' ? 'existing' : 'create' }] }
  }
  if (event.toolName === 'lexora_host_shell' || isShellToolName(event.toolName))
    return { kind: 'workspace', ownedProcess: true }
  if (event.toolName.startsWith('mcp__'))
    return { kind: 'host' }
  if ((classification.access === 'write' || classification.access === 'delete') && classification.paths?.length)
    return { kind: 'paths', paths: classification.paths }
  if (options.workspaceMutationTools.includes(event.toolName))
    return { kind: 'workspace' }
  if (classification.access === 'execute' || !classification.access)
    return { kind: 'host' }
  return { kind: 'none' }
}

async function markPartial(options: MutationToolOptions, runId: string): Promise<void> {
  try {
    await options.changes.markPartial({ conversationId: options.conversationId, runId })
  }
  catch {}
}

async function releaseMutation(lease: MutationLease, settlement: 'released' | 'unknown', options: MutationToolOptions, signal: AbortSignal): Promise<void> {
  if (settlement === 'unknown')
    await lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
  else
    await lease.release()
  // Settlement can prove an unstarted dispatch safe, or discover a persistence
  // failure. Only a remaining hazard for this invocation stops the batch.
  const currentHazard = () => options.mutations.getRunState(lease.runId).hazards.find(item => item.invocationId === lease.invocationId)
  let hazard = currentHazard()
  if (hazard && options.mutationRecovery) {
    // Join the receipt check already started by the coordinator. A lost
    // notification can be resolved without ever replaying the command.
    try {
      await options.mutationRecovery.recheck({ invocationIds: [lease.invocationId], signal })
    }
    catch (cause) {
      throw new ToolBatchError('TOOL_MUTATION_SETTLEMENT_FAILED', { cause })
    }
    hazard = currentHazard()
  }
  if (hazard)
    throw new ToolBatchError(hazard.reason === 'OWNED_PROCESS_CLEANUP_UNCONFIRMED' ? hazard.reason : 'TOOL_MUTATION_SETTLEMENT_FAILED')
}
