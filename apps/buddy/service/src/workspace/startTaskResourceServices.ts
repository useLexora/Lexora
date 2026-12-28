import type { DatabaseSync } from 'node:sqlite'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ServiceHost } from '../../../shared/lifecycle/ServiceHost'
import type { RunEventReader } from '../events/RunEventPorts'
import type { SpaceFileService } from '../spaces/SpaceFileService'
import type { SpaceService } from '../spaces/SpaceService'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ComposerDraftRepository } from '../storage/composerDraftRepository'
import type { ConversationDirectoryGrantRepository } from '../storage/conversationDirectoryGrantRepository'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ConversationTreeRepository } from '../storage/conversationTreeRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { WorkspaceRepository } from '../storage/workspaceRepository'
import { artifactsChanged } from '../../../shared/artifacts/artifactApi'
import { composerResourcesChanged } from '../../../shared/conversation/composerApi'
import { ArtifactService } from '../artifacts/ArtifactService'
import { reconcileLegacyArtifactOutputs } from '../artifacts/LegacyArtifactRecovery'
import { AttachmentService } from '../attachments/AttachmentService'
import { ComposerResourceService } from '../attachments/ComposerResourceService'
import { TaskFileAccess } from '../files/TaskFileAccess'
import { TaskFileService } from '../files/TaskFileService'
import { createArtifactRepository } from '../storage/artifactRepository'
import { createAttachmentRepository } from '../storage/attachmentRepository'
import { createComposerResourceRepository } from '../storage/composerResourceRepository'
import { normalizeComposerWorkspace } from './normalizeComposerWorkspace'
import { WorkspaceStateService } from './WorkspaceStateService'

export async function startTaskResourceServices(host: ServiceHost, options: {
  database: DatabaseSync
  paths: BuddyDataPaths
  eventLog: Pick<RunEventReader, 'listForConversation'>
  conversations: Pick<ConversationRepository, 'filterLiveIds' | 'findById' | 'findMessageById' | 'hasBranch' | 'listResourceMessages' | 'resourceHistoryRevision'>
  conversationGrants: Pick<ConversationDirectoryGrantRepository, 'listActive'>
  drafts: Pick<ComposerDraftRepository, 'findById'>
  publications: Pick<ConversationTreeRepository, 'listPublishedArtifactIds'>
  spaces: Pick<SpaceRepository, 'findById'>
  spaceService: Pick<SpaceService, 'searchLinuxDirectory'>
  spaceFiles: Pick<SpaceFileService, 'inspectLinuxResource'>
  workspace: Pick<WorkspaceRepository, 'getRecord' | 'set'>
  assertConversationWritable: (conversationId: string) => void
  record: ApplicationDiagnosticReporter
  notify: (method: string, params: unknown) => void
}) {
  const { paths, conversations, conversationGrants, spaces, spaceService, spaceFiles, record, notify } = options
  const attachmentService = await host.start('runtime.attachment_storage', ({ defer }) => {
    const service = new AttachmentService({ paths, repository: createAttachmentRepository(options.database), assertConversationWritable: options.assertConversationWritable })
    service.onDidChange(event => record({ event: `attachment.${event.kind.replaceAll('-', '_')}`, level: event.kind === 'cleanup-failed' ? 'warn' : 'info', operationId: event.operationId, revision: event.revision, count: event.count }))
    defer(() => service.dispose())
    return service
  })
  const taskFileService = new TaskFileService(new TaskFileAccess({ conversations, conversationGrants, spaces, paths }))
  const artifactsRepository = createArtifactRepository(options.database)
  const artifactService = await host.start('runtime.artifact_catalogue', ({ defer }) => {
    const service = new ArtifactService({ repository: artifactsRepository, paths, onListenerError: () => record({ event: 'observer.failed', component: 'runtime.artifact_catalogue', level: 'warn' }) })
    service.onDidChange(event => record({ event: `artifact.${event.receipt.cause}.${event.kind.replaceAll('-', '_')}${event.kind === 'batch-settled' ? `.${event.receipt.outcome}.${event.receipt.stage}` : ''}`, level: event.errorCode ? 'warn' : 'info', producerInstanceId: event.sourceId, operationId: event.receipt.operationId, conversationId: event.receipt.conversationId, revision: event.revision, count: event.kind === 'file-written' ? event.receipt.written : event.receipt.artifactIds.length, errorCode: event.errorCode }))
    service.onDidChange((event) => {
      if (event.kind === 'catalogue-committed')
        notify(artifactsChanged.method, { sourceId: event.sourceId, revision: event.revision, conversationId: event.receipt.conversationId })
    })
    defer(() => service.dispose())
    return service
  })
  await host.step('runtime.artifacts', () => reconcileLegacyArtifactOutputs({
    artifacts: artifactsRepository,
    catalogue: artifactService,
    conversations,
    eventLog: options.eventLog,
    paths,
  }))
  const composerResourceService = await host.start('runtime.composer_resources', ({ defer }) => {
    const service = new ComposerResourceService({
      artifacts: artifactService,
      attachments: attachmentService,
      conversationGrants,
      conversations,
      drafts: options.drafts,
      linuxFiles: {
        search: (...args) => spaceService.searchLinuxDirectory(...args),
        inspect: target => spaceFiles.inspectLinuxResource(target),
      },
      publications: options.publications,
      paths,
      repository: createComposerResourceRepository(options.database),
      spaces,
    })
    service.onDidChange(event => notify(composerResourcesChanged.method, {
      revision: event.revision,
      draftIds: [...new Set(event.resources.map(resource => resource.draftId))],
      ...event.reason === 'selection' && event.resources.every(resource => resource.kind === 'created')
        ? { createdResourceIds: event.resources.map(resource => resource.resourceId) }
        : {},
    }))
    service.onDidChange(event => record({ event: 'composer.resources.committed', level: 'info', operationId: event.operationId, revision: event.revision, count: event.resources.length }))
    defer(() => service.dispose())
    return service
  }, ['runtime.attachment_storage', 'runtime.space_files'])
  const workspaceStateService = await host.start('runtime.workspace_state', ({ defer }) => {
    const service = new WorkspaceStateService({ repository: options.workspace, normalize: value => normalizeComposerWorkspace(value, { conversations, resources: composerResourceService }) })
    service.onDidChange(event => record({ event: `workspace.state.${event.kind.replaceAll('-', '_')}`, level: event.kind === 'normalization-failed' ? 'warn' : 'info', operationId: event.operationId, revision: event.revision }))
    defer(() => service.dispose())
    return service
  }, ['runtime.composer_resources'])
  await host.step('runtime.attachments', async () => {
    const attachmentRecovery = await attachmentService.reconcileStorage()
    composerResourceService.recoverInterruptedImports([
      ...attachmentRecovery.invalidAttachmentIds,
      ...attachmentRecovery.missingAttachmentIds,
    ])
    await composerResourceService.cleanupDrafts()
  })
  return { attachmentService, taskFileService, artifactsRepository, artifactService, composerResourceService, workspaceStateService }
}
