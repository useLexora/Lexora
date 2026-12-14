import type { WslWorkspace } from '../../shared/spaces/wslWorkspace'
import { posix } from 'node:path'
import bootstrap from './workspace-runtime.sh?raw'
import { inspectWslDirectory } from './workspaceRuntime'

export async function resolveWslDirectory(target: WslWorkspace, path: string) {
  const { workspace, path: canonicalRoot } = await inspectWslDirectory({ id: target.distributionId, name: target.distributionName }, target.uid, path, null, bootstrap)
  if (canonicalRoot !== path || workspace.home !== target.home || workspace.user !== target.user || isPrivateWslPath(workspace, canonicalRoot))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  return { canonicalRoot, root: canonicalRoot }
}

export function isPrivateWslPath(workspace: WslWorkspace, path: string): boolean {
  const roots = ['/proc', '/sys', '/dev', '/etc/shadow', '/etc/gshadow', ...['.ssh', '.gnupg', '.aws', '.kube', '.mozilla', '.netrc', '.npmrc', '.pgpass', '.pi/agent/auth.json', '.codex/auth.json', '.claude/.credentials.json', '.docker/config.json', '.local/share/lexora/workspace-runtime'].map(relative => posix.join(workspace.home, relative))]
  return roots.some(root => path === root || path.startsWith(`${root}/`))
}
