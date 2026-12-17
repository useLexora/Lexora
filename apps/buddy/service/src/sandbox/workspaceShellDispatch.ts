import type { OwnedProcessSettlement } from '../../../platform/process/supervisedShellProcess'
import type { BuddyExecutionProfile } from '../../../shared/permissions/executionProfile'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { MutationCoordinator } from '../changes/MutationCoordinator'

export interface WorkspaceShellContext {
  getRunContext: () => BuddyExtensionRunContext | null
  getProfile: () => BuddyExecutionProfile
  mutations: MutationCoordinator
  assertExecutionAllowed: (run: BuddyExtensionRunContext, toolCallId: string, toolName: string) => void
}

export function createWorkspaceShellDispatch(context: WorkspaceShellContext, toolCallId: string, toolName: 'lexora_host_shell' | 'lexora_desktop_shell', cancellation?: AbortSignal) {
  const { mutations } = context
  const run = context.getRunContext()
  const invocation = mutations.getCurrentInvocation()
  if (!run || !invocation || invocation.runId !== run.runId)
    throw new Error('SHELL_INVOCATION_REQUIRED')
  const profile = context.getProfile()
  if (profile === 'read_only')
    throw new Error('READ_ONLY_PROFILE')
  const signal = cancellation ? AbortSignal.any([cancellation, run.signal]) : run.signal
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (context.getRunContext() !== run || context.getProfile() !== profile)
      throw new Error('SHELL_INVOCATION_EXPIRED')
    context.assertExecutionAllowed(run, toolCallId, toolName)
  }
  assertCurrent()
  let dispatched = false
  return {
    run,
    signal,
    assertCurrent,
    onDispatched() {
      assertCurrent()
      run.onToolExecutionPhase?.({ toolCallId, toolName, phase: 'executing', executionBasis: 'dispatch' })
      dispatched = true
    },
    onSettlement(settlement: OwnedProcessSettlement) {
      if (!mutations.recordOwnedProcessSettlement({ ...settlement, invocationId: invocation.invocationId }))
        throw new Error('SHELL_INVOCATION_EXPIRED')
    },
    checkOutcome(cause: unknown) {
      if (!dispatched || signal.aborted || mutations.getInvocationSettlement(invocation.invocationId) !== 'unknown')
        return
      const desktop = toolName === 'lexora_desktop_shell'
      const code = desktop ? 'DESKTOP_COMMAND_OUTCOME_UNKNOWN' : 'WORKSPACE_COMMAND_OUTCOME_UNKNOWN'
      throw new Error(`${code}: The command was dispatched, but release was not confirmed. It may still be running or have changed files. Check the ${desktop ? 'desktop' : 'target'} state; do not replay the command.`, { cause })
    },
  }
}
