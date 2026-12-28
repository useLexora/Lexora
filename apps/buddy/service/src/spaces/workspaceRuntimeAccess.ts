import type { RuntimeAccessRequest, RuntimeAccessResult } from '../../../shared/spaces/workspaceRuntimeAccess'
import type { LinuxWorkspaceRuntime } from './LinuxWorkspaceRuntime'
import type { SpaceFileService } from './SpaceFileService'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { linuxWorkspaceFailure } from './linuxWorkspaceFailure'

export async function accessWorkspaceRuntime(files: Pick<SpaceFileService, 'runtimeBinding'>, runtime: Pick<LinuxWorkspaceRuntime, 'access'>, request: RuntimeAccessRequest, signal?: AbortSignal): Promise<RuntimeAccessResult> {
  const { install, feature, ...target } = request
  try {
    const { workspace, validate, detach } = await files.runtimeBinding(target, signal)
    return await runtime.access(workspace, { validate, detach, install, signal, feature })
  }
  catch (error) {
    signal?.throwIfAborted()
    if (error instanceof BuddyServiceError)
      return { status: 'failed', reason: 'directory' }
    if (error instanceof Error && error.message === 'SSH_TARGET_UNSUPPORTED')
      return { status: 'failed', reason: 'unsupported' }
    const reason = workspaceFailure(error)
    switch (reason) {
      case 'storage': case 'hostStorage': case 'execution':
        return { status: 'failed', reason, target: install }
    }
    switch (linuxWorkspaceFailure(error)) {
      case 'WORKSPACE_HOST_DISABLED': return { status: 'failed', reason: 'disabled' }
      case 'WORKSPACE_IDENTITY_CHANGED': return { status: 'failed', reason: 'identity' }
      case 'WORKSPACE_DIRECTORY_UNAVAILABLE': return { status: 'failed', reason: 'directory' }
      case 'WORKSPACE_RUNTIME_UNAVAILABLE': return { status: 'failed', reason: 'runtime' }
      default: return { status: 'failed', reason: 'connection' }
    }
  }
}
