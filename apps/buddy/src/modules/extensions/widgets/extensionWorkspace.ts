import type { ExtensionViewNotification } from '@buddy-shared/extensions/extensionEvents'
import type { WorkspacePreview } from '@buddy-shared/extensions/extensionWorkspace'
import type { ExtensionContext } from '../extensionContext'
import type { ExtensionSurface } from './useExtensionViews'
import { workspaceComparisonSchema, workspaceConfirmationSchema, workspaceFileSchema, workspacePreviewSchema } from '@buddy-shared/extensions/extensionWorkspace'
import { workspaceProgramOperationSchema } from '@buddy-shared/spaces/workspaceProgram'

export interface ExtensionPreview extends WorkspacePreview {
  close: () => void
}

export function createExtensionWorkspace(context: ExtensionContext, surface: ExtensionSurface, publish: (event: ExtensionViewNotification) => void) {
  const session = surface.session!
  const input = surface.input
  const lifetime = new AbortController()
  const port = () => context.data?.workspace?.(input)
  const installed = () => context.state.installed.value.find(item => item.manifest.id === input.extensionId && item.enabled && item.compatible && item.generation === session.generation && !['failed', 'blocked'].includes(item.state))
  const current = () => !lifetime.signal.aborted && surface.session === session && surface.visible && surface.eligible && surface.active && !surface.error
  let prompt: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const binding = input.directory && installed()?.manifest.permissions.programs?.length ? port() : undefined
  const stop = binding && context.data?.observeChanges(input, () => {
    if (!port()) {
      reset()
      binding.closeDiffs()
    }
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (current())
        publish({ type: 'workspace:changed', data: {} })
    }, 240)
  })

  function reset() {
    clearTimeout(timer)
    prompt?.abort()
    surface.preview?.close()
  }

  async function request(method: string, params: unknown, focused: () => void) {
    const plugin = installed()
    if (!current() || !plugin || input.placementId || input.interactionId)
      throw new Error('EXTENSION_METHOD_DENIED')
    if (method === 'workspace.closePreview') {
      surface.preview?.close()
      return null
    }
    if (method === 'workspace.previewDiff') {
      if (!plugin.manifest.contributes.views.some(item => item.id === input.viewType && item.location === 'context') || (input.directory && !port()))
        throw new Error('EXTENSION_METHOD_DENIED')
      const preview = workspacePreviewSchema.parse(params)
      surface.preview?.close()
      return new Promise<void>((resolve) => {
        const close = () => {
          if (surface.preview?.close === close)
            delete surface.preview
          resolve()
        }
        surface.preview = { ...preview, close }
      })
    }
    const scope = port()
    if (!scope || !plugin.manifest.permissions.programs?.length)
      throw new Error('EXTENSION_METHOD_DENIED')
    switch (method) {
      case 'workspace.execute': {
        const remote = plugin.manifest.permissions.remotePrograms
        if (!scope.local && !remote?.length)
          throw new Error('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
        const operation = workspaceProgramOperationSchema.parse(params)
        if (!scope.local && operation.kind === 'run' && !remote?.includes(operation.program))
          throw new Error('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
        if (operation.kind === 'run' && operation.write?.length && scope.dirty(operation.write))
          return 'unsaved'
        const result = await context.state.api.viewRequest(session.id, session.generation, session.token, method, operation)
        if (!current() || !port())
          throw new Error('EXTENSION_VIEW_EXPIRED')
        return result
      }
      case 'workspace.confirm': {
        focused()
        if (prompt)
          return false
        const data = workspaceConfirmationSchema.parse(params)
        prompt = new AbortController()
        try {
          return await scope.confirm({ ...data, title: `${plugin.manifest.name} · ${data.title}` }, prompt.signal) && current()
        }
        finally { prompt = undefined }
      }
      case 'workspace.openFile':
        focused()
        return scope.openFile(workspaceFileSchema.parse(params).path)
      case 'workspace.openDiff':
        focused()
        return scope.openDiff(workspaceComparisonSchema.parse(params))
      default: throw new Error('EXTENSION_METHOD_DENIED')
    }
  }

  return {
    request,
    reset,
    dispose() {
      lifetime.abort()
      stop?.()
      reset()
      binding?.closeDiffs()
    },
  }
}
