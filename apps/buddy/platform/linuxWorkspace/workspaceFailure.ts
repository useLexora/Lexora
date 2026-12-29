import type { WslConnectionError } from '../../shared/spaces/linuxWorkspace'
import { DownloadRouteError } from '../network/downloadBytes'

export function workspaceFailure(error: unknown): WslConnectionError {
  if (error instanceof DownloadRouteError || (error instanceof Error && error.name === 'TimeoutError'))
    return 'download'
  const reasons: Record<string, WslConnectionError> = {
    WSL_RELEASE_ASSET_UNAVAILABLE: 'release',
    WSL_LOCAL_PACKAGE_INVALID: 'localPackage',
    WSL_LOCAL_VERIFICATION_UNAVAILABLE: 'verification',
    WSL_HOST_CACHE_STORAGE: 'hostStorage',
    WORKSPACE_PROTOCOL_INVALID: 'execution',
    WSL_RUNTIME_EXECUTION: 'execution',
    WSL_RUNTIME_STORAGE: 'storage',
    WSL_RUNTIME_TIMEOUT: 'timeout',
    WSL_WORKSPACE_USER_CHANGED: 'identity',
    WSL_WORKSPACE_DIRECTORY_UNAVAILABLE: 'directory',
  }
  return error instanceof Error ? reasons[error.message] ?? 'distribution' : 'distribution'
}
