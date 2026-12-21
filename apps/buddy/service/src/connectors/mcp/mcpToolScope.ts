import type { BuddySessionMode } from '../../../../shared/permissions/sessionMode'

export type McpToolScope = 'all' | 'http-only' | 'workspace'

export function sessionMcpScope(linux: boolean, mode: BuddySessionMode): McpToolScope {
  if (!linux)
    return 'all'
  return mode === 'interactive' ? 'workspace' : 'http-only'
}
