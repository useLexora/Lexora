import type { WslPreparationError } from '../releases/workspaceRuntime.ts'
import { z } from 'zod'

export const wslWorkspaceSchema = z.object({
  distributionId: z.uuid(),
  distributionName: z.string().min(1).max(256),
  uid: z.number().int().min(0).max(0xFFFF_FFFF),
  user: z.string().min(1).max(256),
  home: z.string().startsWith('/').max(4096),
}).strict()

export type WslWorkspace = z.infer<typeof wslWorkspaceSchema>

export interface WslDirectoryPage {
  workspace: WslWorkspace
  path: string
  directories: string[]
  nextOffset: number | null
}

export type WslConnectionError = WslPreparationError | 'identity' | 'replaced' | 'directory'

export type WslBrowseResult = { status: 'ready', page: WslDirectoryPage } | { status: 'failed', reason: WslConnectionError }

export function parseWslNetworkPath(path: string): { name: string, path: string } | null {
  const parts = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(path)
  return parts ? { name: parts[1]!, path: `/${(parts[2] ?? '').split('\\').filter(Boolean).join('/')}` } : null
}

export function wslChildPath(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

export function wslParentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

export function sameWslWorkspace(left?: WslWorkspace, right?: WslWorkspace): boolean {
  return left?.distributionId === right?.distributionId && left?.uid === right?.uid
}
