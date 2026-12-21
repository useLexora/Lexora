import type { SshHostStore } from '../../platform/ssh/sshHosts'
import type { ImagePreviewSessions } from './images/registerImageSessionIpc'
import type { BuddyServiceSupervisor } from './runtime/BuddyServiceSupervisor'
import { dirname } from 'node:path'
import process from 'node:process'
import { app, net, protocol } from 'electron'
import { readNativeBoundedFile } from '../../platform/filesystem/nativeBoundedFile'
import { resolveBuddyFileReader } from '../../platform/native/nativeHost'
import { attachmentsRequestSchemas } from '../../shared/conversation/attachmentApi'
import { composerResourcesRpc } from '../../shared/conversation/composerApi'
import { ARTIFACT_PROTOCOL, ATTACHMENT_PROTOCOL, FILE_PROTOCOL } from '../../shared/platform/desktopSchemes'
import { attachmentHostRpc, attachmentPreviewResultSchema } from '../../shared/runtime/attachmentHostProtocol'
import { createAttachmentPreviewCache } from './attachmentPreviewCache'
import { handleMediaRequest } from './mediaProtocol'
import { resolveDevelopmentRendererUrl } from './security/navigationPolicy'

export function createLocalPreviewReader(runtime: Pick<BuddyServiceSupervisor, 'request'>, sshHosts?: SshHostStore) {
  const fileReader = resolveBuddyFileReader({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath })
  return (url: URL, signal: AbortSignal) => {
    if (url.protocol === 'lexora-attachment:')
      return net.fetch(url.href, { signal, cache: 'no-store', redirect: 'error' })
    return handleMediaRequest(new Request(url, { signal }), runtime, fileReader, true, sshHosts)
  }
}

export function installAttachmentProtocol(runtime: Pick<BuddyServiceSupervisor, 'request' | 'requestHost'>, images: ImagePreviewSessions, sshHosts?: SshHostStore): () => void {
  const fileReader = resolveBuddyFileReader({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath })
  const developmentUrl = resolveDevelopmentRendererUrl(process.env.ELECTRON_RENDERER_URL, app.isPackaged)
  const rendererOrigin = developmentUrl ? new URL(developmentUrl).origin : 'lexora-app://renderer'
  const previews = createAttachmentPreviewCache(async (attachmentId, ifVersion, signal) => attachmentPreviewResultSchema.parse(
    await runtime.requestHost(attachmentHostRpc.readPreview, { attachmentId, ifVersion }, { signal }),
  ))
  function allowRendererRead(handler: (request: Request) => Promise<Response>) {
    return async (request: Request) => {
      const response = await handler(request)
      if (request.headers.get('origin') === rendererOrigin) {
        response.headers.set('access-control-allow-origin', rendererOrigin)
        response.headers.set('access-control-expose-headers', 'x-lexora-error-code')
        response.headers.set('vary', 'Origin')
      }
      return response
    }
  }
  void protocol.handle(ATTACHMENT_PROTOCOL, allowRendererRead(async (request) => {
    if (request.method !== 'GET')
      return new Response(null, { status: 405 })

    const url = new URL(request.url)
    if (url.hostname === 'opened-image') {
      for (const { session } of images.values()) {
        const response = session.response(request.url)
        if (response)
          return response
      }
      return new Response(null, { status: 404 })
    }
    if (url.hostname === 'local-preview') {
      try {
        const [draftId, resourceId, extra] = url.pathname.slice(1).split('/').map(decodeURIComponent)
        if (extra !== undefined)
          return new Response(null, { status: 400 })
        const input = composerResourcesRpc.resolvePreview.input.parse({ draftId, resourceId })
        const preview = composerResourcesRpc.resolvePreview.response.parse(await runtime.request(composerResourcesRpc.resolvePreview.method, input))
        const bytes = await readNativeBoundedFile(dirname(preview.path), preview.path, 10 * 1024 * 1024, request.signal, fileReader)
        return new Response(bytes, { headers: { 'cache-control': 'private, no-store', 'content-type': preview.mimeType, 'x-content-type-options': 'nosniff' } })
      }
      catch {
        return new Response(null, { status: 404 })
      }
    }
    if (url.hostname !== 'preview')
      return new Response(null, { status: 404 })

    const id = decodeURIComponent(url.pathname.slice(1))
    if (!id || id.includes('/'))
      return new Response(null, { status: 400 })

    try {
      const input = attachmentsRequestSchemas.attachmentPreview.parse({ attachmentId: id })
      const image = await previews.get(input.attachmentId, request.signal)
      return new Response(image, { headers: { 'cache-control': 'private, max-age=300', 'content-type': image.type, 'x-content-type-options': 'nosniff' } })
    }
    catch {
      return new Response(null, { status: 404 })
    }
  }))

  void protocol.handle(ARTIFACT_PROTOCOL, allowRendererRead(request => handleMediaRequest(request, runtime, fileReader)))

  // File media includes audio and video. Only a prepared image may be read
  // by the owner through the CORS-enabled attachment endpoint.
  void protocol.handle(FILE_PROTOCOL, request => handleMediaRequest(request, runtime, fileReader, false, sshHosts))

  return () => {
    previews.clear()
    protocol.unhandle(FILE_PROTOCOL)
    protocol.unhandle(ATTACHMENT_PROTOCOL)
    protocol.unhandle(ARTIFACT_PROTOCOL)
  }
}
