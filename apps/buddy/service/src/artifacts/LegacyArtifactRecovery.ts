import type { BuddyRunEvent } from '../events/BuddyRunEvent'
import type { RunEventReader } from '../events/RunEventPorts'
import type { ArtifactRepository } from '../storage/artifactRepository'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ArtifactService } from './ArtifactService'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { buddyRunOutputPayloadSchema } from '../../../shared/runs/runOutput'
import { RunEventCorruptionError } from '../events/RunEventFailure'
import { inferArtifactMimeType } from './ArtifactService'

const DIRECTORY_BATCH_SIZE = 32

const legacyOutputTools = new Set([
  'lexora_artifact_present',
  'lexora_image_generate',
])

export async function reconcileLegacyArtifactOutputs(options: {
  artifacts: Pick<ArtifactRepository, 'findByCurrentPath' | 'findById'>
  catalogue: Pick<ArtifactService, 'recoverLegacyRecords'>
  conversations: Pick<ConversationRepository, 'findById' | 'filterLiveIds'>
  eventLog: Pick<RunEventReader, 'listForConversation'>
  paths: Pick<BuddyDataPaths, 'conversationArtifactsDirectory' | 'conversationsDirectory'>
}): Promise<number> {
  const directories = await listDirectories(options.paths.conversationsDirectory)

  const candidates = directories.filter(entry => entry.isDirectory()).map(entry => entry.name)
  if (!candidates.length)
    return 0
  const ids = options.conversations.filterLiveIds(candidates)
  let recovered = 0
  for (let offset = 0; offset < ids.length; offset += DIRECTORY_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + DIRECTORY_BATCH_SIZE)
    const paths = batch.map(id => options.paths.conversationArtifactsDirectory(id))
    const checks = await Promise.allSettled(paths.map(directory => stat(directory, { throwIfNoEntry: false })))
    for (const [index, check] of checks.entries()) {
      if (check.status === 'rejected' || !check.value?.isDirectory())
        continue
      const conversation = options.conversations.findById(batch[index]!)
      if (!conversation || conversation.deletedAt !== null)
        continue
      recovered += await recoverConversationArtifacts({
        artifacts: options.artifacts,
        catalogue: options.catalogue,
        conversationId: conversation.id,
        eventLog: options.eventLog,
        directory: paths[index]!,
      })
    }
  }
  return recovered
}

async function listDirectories(directory: string) {
  try {
    return await readdir(directory, { encoding: 'utf8', withFileTypes: true })
  }
  catch {
    return []
  }
}

async function recoverConversationArtifacts(options: {
  artifacts: Pick<ArtifactRepository, 'findByCurrentPath' | 'findById'>
  catalogue: Pick<ArtifactService, 'recoverLegacyRecords'>
  conversationId: string
  eventLog: Pick<RunEventReader, 'listForConversation'>
  directory: string
}): Promise<number> {
  const files = await listLegacyArtifactFiles(options.directory)
  if (files === null)
    return 0

  let events: BuddyRunEvent[]
  try {
    events = options.eventLog.listForConversation(options.conversationId, { limit: 10_000 })
  }
  catch (error) {
    if (error instanceof RunEventCorruptionError)
      return 0
    throw error
  }
  const outputs = listLegacyOutputs(events)
  if (
    outputs.length === 0
    || new Set(outputs.map(output => output.artifactId)).size !== outputs.length
  ) {
    return 0
  }

  if (files.items.length !== outputs.length)
    return 0
  for (const [index, output] of outputs.entries()) {
    const file = files.items[index]!
    const existing = options.artifacts.findById(output.artifactId)
    const path = options.artifacts.findByCurrentPath(options.conversationId, file.path)
    if ((existing && (existing.conversationId !== options.conversationId || existing.currentPath !== file.path)) || (path && path.id !== output.artifactId))
      return 0
  }

  return options.catalogue.recoverLegacyRecords(outputs.map((output, index) => {
    const file = files.items[index]!
    return {
      conversationId: options.conversationId,
      createdAt: output.createdAt,
      currentPath: file.path,
      directoryGrantId: options.conversationId,
      directoryRoot: files.root,
      id: output.artifactId,
      kind: 'file',
      mimeType: inferArtifactMimeType(file.path),
      name: basename(file.path),
      relativePath: basename(file.path),
      sizeBytes: file.sizeBytes,
      sourceArtifactId: null,
      updatedAt: output.createdAt,
    }
  }))
}

function listLegacyOutputs(events: readonly BuddyRunEvent[]): Array<{
  artifactId: string
  createdAt: string
  runId: string
  sequence: number
}> {
  return events.flatMap((event) => {
    if (event.type !== 'output.produced')
      return []
    const output = buddyRunOutputPayloadSchema.safeParse(event.payload)
    if (!output.success || !legacyOutputTools.has(output.data.sourceToolName))
      return []
    return output.data.artifactIds.map(artifactId => ({
      artifactId,
      createdAt: event.createdAt,
      runId: event.runId,
      sequence: event.sequence,
    }))
  }).sort((left, right) => (
    left.createdAt.localeCompare(right.createdAt)
    || left.runId.localeCompare(right.runId)
    || left.sequence - right.sequence
  ))
}

async function listLegacyArtifactFiles(directory: string): Promise<{
  items: Array<{ path: string, sizeBytes: number }>
  root: string
} | null> {
  try {
    const root = await realpath(directory)
    const entries = await readdir(root, { withFileTypes: true })
    const items = (await Promise.all(entries.filter(entry => entry.isFile()).map(async (entry) => {
      const path = join(root, entry.name)
      const metadata = await stat(path)
      return metadata.isFile()
        ? { modifiedAt: metadata.mtimeMs, path, sizeBytes: metadata.size }
        : null
    }))).filter((item): item is NonNullable<typeof item> => item !== null).sort((left, right) => left.modifiedAt - right.modifiedAt || left.path.localeCompare(right.path))
    return { items, root }
  }
  catch {
    return null
  }
}
