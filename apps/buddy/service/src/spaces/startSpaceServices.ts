import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ServiceHost } from '../../../shared/lifecycle/ServiceHost'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { LinuxWorkspaceRuntime } from './LinuxWorkspaceRuntime'
import { join } from 'node:path'
import { spaceChanged } from '../../../shared/spaces/spaceApi'
import { spaceFilesChanged } from '../../../shared/spaces/spaceFileApi'
import { FileResourceCoordinator } from '../files/FileResourceCoordinator'
import { NativeFileEngine } from '../files/NativeFileEngine'
import { SpaceFileService } from './SpaceFileService'
import { SpaceService } from './SpaceService'

export async function startSpaceServices(host: ServiceHost, options: {
  buddyHome: string
  spacesRepository: SpaceRepository
  linuxRuntime: LinuxWorkspaceRuntime | undefined
  record: ApplicationDiagnosticReporter
  notify: (method: string, params: unknown) => void
}) {
  const { spacesRepository, linuxRuntime, record, notify } = options
  const spaceService = await host.start('runtime.spaces', ({ defer }) => {
    const service = new SpaceService(spacesRepository, () => record({ event: 'space.observer.failed', level: 'warn' }), linuxRuntime)
    const notices = service.onDidCommit(({ sourceId, revision, spaceId, kind }) => notify(spaceChanged.method, { sourceId, revision, spaceId, kind }))
    const diagnostics = service.onDidCommit(event => record({ event: `space.${event.kind.replaceAll('-', '_')}`, level: 'info', spaceId: event.spaceId, revision: event.revision, count: event.directories.length }))
    defer(async () => {
      await service.dispose()
      diagnostics.dispose()
      notices.dispose()
    })
    return service
  })
  const fileEngine = await host.start('runtime.file_engine', async ({ defer }) => {
    const engine = new NativeFileEngine(join(options.buddyHome, 'file-operations'))
    defer(() => engine.dispose())
    await engine.ready()
    return engine
  })
  const fileResources = new FileResourceCoordinator(fileEngine)
  const spaceFiles = await host.start('runtime.space_files', ({ defer }) => {
    const service = new SpaceFileService(spacesRepository, fileEngine, linuxRuntime)
    const notices = service.onDidChange(event => notify(spaceFilesChanged.method, event))
    const revoked = spaceService.onDidCommit(event => service.revoke(event.revokedDirectoryIds))
    defer(() => {
      notices.dispose()
      revoked.dispose()
    })
    const diagnostics = service.onDidChange(event => record({ event: `space.file.${event.kind.replaceAll('-', '_')}`, level: event.kind === 'response-denied' ? 'warn' : 'info', operationId: event.operationId, spaceId: event.spaceId, directoryId: event.directoryId, revision: event.revision }))
    defer(async () => {
      await service.dispose()
      diagnostics.dispose()
    })
    return service
  }, ['runtime.spaces', 'runtime.file_engine'])
  return { spaceService, fileEngine, fileResources, spaceFiles }
}
