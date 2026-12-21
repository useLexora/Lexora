import type { BuddyServiceSupervisor } from './runtime/BuddyServiceSupervisor'
import { protocol } from 'electron'
import { buddiesRpc, buddyAvatarRefSchema } from '../../shared/buddies/buddyApi'
import { AVATAR_PROTOCOL } from '../../shared/platform/desktopSchemes'

export function installAvatarProtocol(runtime: Pick<BuddyServiceSupervisor, 'request'>): () => void {
  const pending = new Map<string, Promise<Blob | null>>()
  async function read(id: string) {
    const { method, response } = buddiesRpc.readAvatar
    const image = response.parse(await runtime.request(method, { id }))
    return image && new Blob([new Uint8Array(image.bytes)], { type: image.mimeType })
  }

  protocol.handle(AVATAR_PROTOCOL, async (request) => {
    if (request.method !== 'GET')
      return new Response(null, { status: 405 })
    const url = new URL(request.url)
    const ref = buddyAvatarRefSchema.safeParse(`image:${url.pathname.slice(1)}`)
    if (url.host !== 'image' || !ref.success)
      return new Response(null, { status: 400 })
    try {
      const id = ref.data
      let result = pending.get(id)
      if (!result) {
        result = read(id).finally(() => pending.delete(id))
        pending.set(id, result)
      }
      const image = await result
      if (image)
        return new Response(image, { headers: { 'content-type': image.type, 'cache-control': 'private, max-age=3600, immutable', 'x-content-type-options': 'nosniff' } })
    }
    catch {
      return new Response(null, { status: 503 })
    }
    return new Response(null, { status: 404 })
  })
  return () => protocol.unhandle(AVATAR_PROTOCOL)
}
