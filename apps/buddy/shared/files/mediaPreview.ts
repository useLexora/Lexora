import type { SpaceFileTarget } from '../spaces/spaceFileApi'
import type { TaskFileTarget } from './taskFileApi'
import { z } from 'zod'
import { releaseVersionSchema } from '../releases/version'
import { isAbsolutePath } from '../runtime/apiValidation'
import { sshWorkspaceSchema } from '../spaces/linuxWorkspace'
import { isImageMimeType, mediaKindForMimeType } from './fileMimeTypes'

export const mediaPreviewLocationSchema = z.object({
  ssh: z.object({ workspace: sshWorkspaceSchema, version: releaseVersionSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  wsl: z.object({ distributionId: z.uuid(), uid: z.number().int().nonnegative().max(0xFFFF_FFFF), version: releaseVersionSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  path: z.string().refine(isAbsolutePath),
  root: z.string().refine(isAbsolutePath),
  mimeType: z.string().refine(value => isImageMimeType(value) || mediaKindForMimeType(value) !== null),
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  identity: z.string().min(1).max(512),
}).strict().refine(value => !(value.ssh && value.wsl))

export type MediaPreviewLocation = z.infer<typeof mediaPreviewLocationSchema>

export function mediaFileIdentity(metadata: { dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint, ctimeNs: bigint }): string {
  return [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':')
}

export function taskFileMediaUrl(target: TaskFileTarget): string {
  return `lexora-file://task-media/?${new URLSearchParams(target)}`
}

export function spaceFileMediaUrl(target: SpaceFileTarget): string {
  const query = new URLSearchParams({
    spaceId: target.spaceId,
    directoryId: target.directoryId,
    revision: String(target.revision),
    path: target.path,
  })
  return `lexora-file://media/?${query}`
}
