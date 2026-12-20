export const WORKSPACE_FAILURES = [
  'WORKSPACE_CONNECTION_FAILED',
  'WORKSPACE_HOST_DISABLED',
  'WORKSPACE_IDENTITY_CHANGED',
  'WORKSPACE_DIRECTORY_UNAVAILABLE',
  'WORKSPACE_RUNTIME_UNAVAILABLE',
] as const

export function linuxWorkspaceFailure(error: unknown): typeof WORKSPACE_FAILURES[number] | undefined {
  if (!(error instanceof Error) || error.name === 'AbortError')
    return
  const code = 'code' in error && typeof error.code === 'string' ? error.code : error.message
  switch (code) {
    case 'SSH_HOST_DISABLED':
      return 'WORKSPACE_HOST_DISABLED'
    case 'SSH_HOST_KEY_CHANGED':
    case 'SSH_IDENTITY_CHANGED':
    case 'SSH_IDENTITY_INVALID':
    case 'WSL_WORKSPACE_USER_CHANGED':
    case 'WSL_RUNTIME_TARGET_CHANGED':
    case 'WSL_RUNTIME_IDENTITY_INVALID':
      return 'WORKSPACE_IDENTITY_CHANGED'
    case 'SSH_PASSWORD_REQUIRED':
    case 'SSH_AUTHENTICATION_FAILED':
    case 'SSH_VAULT_UNAVAILABLE':
    case 'SSH_CONNECTION_FAILED':
    case 'WSL_RUNTIME_TIMEOUT':
    case 'WSL_DISTRIBUTION_UNAVAILABLE':
      return 'WORKSPACE_CONNECTION_FAILED'
    case 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE':
    case 'SSH_WORKSPACE_DIRECTORY_UNAVAILABLE':
      return 'WORKSPACE_DIRECTORY_UNAVAILABLE'
    case 'SSH_INSTALL_FAILED':
    case 'SSH_TARGET_UNSUPPORTED':
    case 'SSH_RUNTIME_UNAVAILABLE':
    case 'SSH_RUNTIME_EXECUTION':
    case 'WSL_HOST_CACHE_STORAGE':
    case 'WSL_LOCAL_VERIFICATION_UNAVAILABLE':
    case 'WSL_LOCAL_PACKAGE_INVALID':
    case 'WSL_RELEASE_ASSET_UNAVAILABLE':
    case 'WSL_RUNTIME_DAMAGED':
    case 'WSL_RUNTIME_ARCHIVE_INVALID':
    case 'WSL_RUNTIME_CACHE_INVALID':
    case 'WSL_RUNTIME_EXECUTION':
    case 'WSL_RUNTIME_STORAGE':
    case 'WSL_RUNTIME_UNAVAILABLE':
      return 'WORKSPACE_RUNTIME_UNAVAILABLE'
    default:
      return WORKSPACE_FAILURES.find(value => value === code)
  }
}
