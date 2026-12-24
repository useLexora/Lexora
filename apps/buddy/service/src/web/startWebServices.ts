import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ServiceHost } from '../../../shared/lifecycle/ServiceHost'
import type { WebSearchModelSelection } from '../../../shared/network/webProtocol'
import type { RuntimePlatform } from '../platform/RuntimePlatform'
import type { ProviderExecutionModelResolver } from '../providers/ProviderExecutionModelResolver'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { WorkspaceRepository } from '../storage/workspaceRepository'
import { webSettingsChanged } from '../../../shared/network/webApi'
import { nativeSearchFamily } from './NativeWebSearch'
import { observeWebDiagnostics, observeWebHostDiagnostics } from './observeWebDiagnostics'
import { resolveWebSearchModel } from './resolveWebSearchModel'
import { WebCapabilityService } from './WebCapabilityService'
import { WebSettingsService } from './WebSettingsService'

export async function startWebServices(host: ServiceHost, options: {
  workspace: Pick<WorkspaceRepository, 'get' | 'set'>
  platform: Pick<RuntimePlatform, 'webSecrets' | 'createWeb'>
  executionModels: Pick<ProviderExecutionModelResolver, 'getRuntime' | 'resolveAvailable'>
  paths: BuddyDataPaths
  record: ApplicationDiagnosticReporter
  notify: (method: string, params: unknown) => void
}) {
  const { workspace, record, notify, executionModels, paths } = options
  const resolveSearchModel = (selection: WebSearchModelSelection) => resolveWebSearchModel(executionModels, selection)
  const webSettings = await host.start('runtime.web_settings', ({ defer }) => {
    const service = new WebSettingsService(workspace, options.platform.webSecrets, async selection => nativeSearchFamily(await resolveSearchModel(selection)) !== null)
    const notifications = service.onDidChange(change => notify(webSettingsChanged.method, { operationId: change.operationId, revision: change.revision }))
    const diagnostics = service.onDidChange(change => record({ event: `web.settings.${change.kind.replaceAll('-', '_')}`, level: change.kind === 'credential-failed' ? 'warn' : 'info', operationId: change.operationId, revision: change.revision }))
    defer(async () => {
      await service.dispose()
      notifications.dispose()
      diagnostics.dispose()
    })
    return service
  })
  const webHost = await host.start('runtime.web_host', ({ defer }) => {
    const client = options.platform.createWeb()
    const diagnostics = observeWebHostDiagnostics(client, record)
    defer(async () => {
      await client.dispose()
      diagnostics.dispose()
    })
    return client
  })
  const webService = await host.start('runtime.web', ({ defer }) => {
    const service = new WebCapabilityService({
      host: webHost,
      models: executionModels.getRuntime(),
      resolveSearchModel,
      paths,
      settings: webSettings,
    })
    const diagnostics = observeWebDiagnostics(service, record)
    defer(async () => {
      await service.dispose()
      diagnostics.dispose()
    })
    return service
  })
  return { webSettings, webService }
}
