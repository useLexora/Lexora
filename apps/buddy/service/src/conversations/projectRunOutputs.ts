import type { BuddyRunEvent } from '../events/BuddyRunEvent'
import type { ArtifactRecord } from '../storage/artifactRepository'
import { buddyRunOutputPayloadSchema } from '../../../shared/runs/runOutput'

export function projectRunOutputs(
  events: readonly Pick<BuddyRunEvent, 'type' | 'payload' | 'runId' | 'createdAt'>[],
  listArtifacts: (ids: readonly string[]) => readonly ArtifactRecord[],
) {
  const outputs = events.flatMap((event) => {
    if (event.type !== 'output.produced')
      return []
    const output = buddyRunOutputPayloadSchema.safeParse(event.payload)
    if (!output.success)
      return []
    return [{ event, artifactIds: [...new Set(output.data.artifactIds)], sourceToolCallId: output.data.sourceToolCallId }]
  })
  if (!outputs.length)
    return []
  const records = listArtifacts(outputs.flatMap(output => output.artifactIds))
  const artifactsById = new Map(records.map(record => [record.id, record]))
  return outputs.flatMap(({ event, artifactIds, sourceToolCallId }) => {
    const projectedArtifacts = artifactIds.flatMap((artifactId) => {
      const artifact = artifactsById.get(artifactId)
      return artifact
        ? [toPublicArtifact(artifact, event.runId, sourceToolCallId)]
        : []
    })
    return projectedArtifacts.length > 0
      ? [{
          artifacts: projectedArtifacts,
          createdAt: event.createdAt,
          runId: event.runId,
          sourceToolCallId,
        }]
      : []
  })
}

function toPublicArtifact(
  record: ArtifactRecord,
  runId: string,
  sourceToolCallId: string,
) {
  return {
    artifactId: record.id,
    conversationId: record.conversationId,
    createdAt: record.createdAt,
    kind: record.kind,
    mimeType: record.mimeType,
    name: record.name,
    path: record.currentPath,
    previewUrl: null,
    runId,
    sizeBytes: record.sizeBytes,
    sourceArtifactId: record.sourceArtifactId,
    sourceToolCallId,
    updatedAt: record.updatedAt,
  }
}
