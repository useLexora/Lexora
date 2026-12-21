import type { LinuxWorkspace } from '../../shared/spaces/linuxWorkspace'
import { posix } from 'node:path'
import bootstrap from './workspace-runtime.sh?raw'
import { inspectLinuxDirectory } from './workspaceRuntime'

export async function resolveLinuxDirectory(target: LinuxWorkspace, path: string, signal?: AbortSignal) {
  const { workspace, path: canonicalRoot } = await inspectLinuxDirectory(target, path, null, bootstrap, signal)
  if (canonicalRoot !== path || isPrivateLinuxPath(workspace, canonicalRoot))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  return { canonicalRoot, root: canonicalRoot }
}

export function privateRoots(workspace: LinuxWorkspace) {
  return ['/proc', '/sys', '/dev', '/etc/shadow', '/etc/gshadow', ...['.ssh', '.gnupg', '.aws', '.kube', '.mozilla', '.netrc', '.npmrc', '.pgpass', '.pi/agent/auth.json', '.codex/auth.json', '.claude/.credentials.json', '.docker/config.json', '.local/share/lexora/workspace-runtime'].map(relative => posix.join(workspace.home, relative))]
}

export function isPrivateLinuxPath(workspace: LinuxWorkspace, path: string): boolean {
  return privateRoots(workspace).some(root => path === root || path.startsWith(`${root}/`))
}

export function containsPrivateLinuxPath(workspace: LinuxWorkspace, path: string): boolean {
  return isPrivateLinuxPath(workspace, path) || privateRoots(workspace).some(root => root.startsWith(path === '/' ? '/' : `${path}/`))
}
