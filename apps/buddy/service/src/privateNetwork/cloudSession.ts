import process from 'node:process'
import { request } from 'undici'
import { z } from 'zod'
import { cloudAccountSchema } from '../../../shared/privateNetwork/management'
import { privateNetworkSecretSchema } from '../../../shared/privateNetwork/pairing'
import { requestCloudAuthorization } from './relayAuthorization'
import { relayOrigins } from './relayOrigins'

const platforms: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const exchange = cloudAccountSchema.extend({ token: privateNetworkSecretSchema })
const account = cloudAccountSchema.extend({ relayPaused: z.boolean() })
export const cloudSessionSchema = exchange.extend({ origin: z.literal(relayOrigins.cloud) })
export type CloudSession = z.infer<typeof cloudSessionSchema>

type CloudPath = '/v1/auth/exchange' | '/v1/auth/logout' | '/v1/auth/me' | '/v1/relay/tickets' | '/v1/relay/pairings' | '/v1/relay/pairings/cancel'

export async function cloudPost(path: CloudPath, input: object, bearer?: string, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(8000)
  const response = await request(`${relayOrigins.cloud}${path}`, {
    method: 'POST',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(input),
  })
  if (response.statusCode < 200 || response.statusCode >= 300) {
    await response.body.dump({ limit: 4096 }).catch(() => {})
    if (response.statusCode === 403)
      throw new Error('CLOUD_FORBIDDEN')
    throw new Error(response.statusCode === 401 ? 'CLOUD_UNAUTHORIZED' : 'CLOUD_UNAVAILABLE')
  }
  if (response.statusCode === 204) {
    await response.body.dump()
    return null
  }
  let text = ''
  for await (const chunk of response.body) {
    text += chunk
    if (text.length > 4096)
      throw new Error('CLOUD_INVALID_RESPONSE')
  }
  return JSON.parse(text) as unknown
}

export async function loginCloud(openExternal: (url: string) => Promise<void>, signal: AbortSignal): Promise<CloudSession> {
  const input = await requestCloudAuthorization(openExternal, signal)
  const result = exchange.parse(await cloudPost('/v1/auth/exchange', { ...input, platform: platforms[process.platform] }, undefined, signal))
  if (Date.parse(result.expiresAt) <= Date.now())
    throw new Error('CLOUD_INVALID_RESPONSE')
  return { ...result, origin: relayOrigins.cloud }
}

export async function getCloudAccount({ token }: CloudSession) {
  return account.parse(await cloudPost('/v1/auth/me', {}, token))
}

export async function logoutCloud({ token }: CloudSession) {
  await cloudPost('/v1/auth/logout', {}, token)
}
