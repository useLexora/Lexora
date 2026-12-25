import type { ProviderAuthInteraction } from '../../agent/contracts/ai'
import { setTimeout as sleep } from 'node:timers/promises'

export type Fields = Record<string, string>
export type Payload = Record<string, unknown>

export function required(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`Invalid OAuth field: ${field}`)
  return value
}

export function seconds(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.ceil(value * 1000)))
    throw new Error('Invalid OAuth lifetime')
  return value
}

export function https(value: unknown) {
  const url = new URL(required(value, 'url'))
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Untrusted OAuth URL')
  return url.href
}

export function post(fields: Fields, json = false): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: json ? JSON.stringify(fields) : new URLSearchParams(fields),
  }
}

// Never follow redirects with a grant, and never include a response body in
// diagnostics. Some providers echo request data on invalid authorization.
export async function request(endpoint: string, signal: AbortSignal, init: RequestInit = {}) {
  signal.throwIfAborted()
  const response = await fetch(https(endpoint), {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: { Accept: 'application/json', ...init.headers },
  })
  const body: unknown = await response.json().catch(() => null)
  signal.throwIfAborted()
  const valid = !!body && typeof body === 'object' && !Array.isArray(body)
  if (!valid && response.ok && response.status !== 204)
    throw new Error('Invalid OAuth response')
  return { response, data: valid ? body as Payload : {} }
}

export function unwrap({ response, data }: Awaited<ReturnType<typeof request>>) {
  if (!response.ok || data.error)
    throw new Error(`OAuth request failed (HTTP ${response.status})`)
  return data
}

interface DeviceFlow {
  start: string
  token: string
  client: string
  scope?: string
  codex?: boolean
  json?: boolean
  immediate?: boolean
  userAgent?: string
}

// RFC 8628, including providers returning HTTP 200 for a pending grant.
// The Codex device API returns an authorization code and verifier together.
export async function authorizeDevice(input: ProviderAuthInteraction, flow: DeviceFlow) {
  const payload = (fields: Fields) => {
    const init = post(fields, flow.json)
    return flow.userAgent ? { ...init, headers: { ...init.headers, 'User-Agent': flow.userAgent } } : init
  }
  const fields: Fields = { client_id: flow.client }
  if (flow.scope)
    fields.scope = flow.scope
  const device = unwrap(await request(flow.start, input.signal, payload(fields)))
  const userCode = required(device.user_code, 'user_code')
  const verificationUri = flow.codex ? 'https://auth.openai.com/codex/device' : https(device.verification_uri_complete ?? device.verification_uri)
  const lifetime = Math.min(seconds(device.expires_in ?? 900), 86_400)
  const secondsBetweenPolls = Number(device.interval ?? 5)
  let interval = flow.codex && secondsBetweenPolls === 0 ? 1 : Math.max(1, seconds(secondsBetweenPolls))
  const params: Fields = flow.codex
    ? { user_code: userCode, device_auth_id: required(device.device_auth_id, 'device_auth_id') }
    : {
        client_id: flow.client,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: required(device.device_code, 'device_code'),
      }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.ceil(lifetime * 1000))])
  input.notify({ type: 'device_code', userCode, verificationUri, intervalSeconds: interval, expiresInSeconds: lifetime })
  for (let attempt = 0; ; attempt++) {
    if (attempt || !flow.immediate)
      await sleep(Math.min(interval, lifetime) * 1000, undefined, { signal })
    const result = await request(flow.token, signal, payload(params))
    const { error } = result.data
    const code = error && typeof error === 'object' && 'code' in error ? error.code : error
    if (code === 'slow_down') {
      interval = Math.max(interval + 5, Number(result.data.interval) || 0)
      continue
    }
    if (code === 'authorization_pending' || (flow.codex && (code === 'deviceauth_authorization_pending' || [403, 404].includes(result.response.status))))
      continue
    return unwrap(result)
  }
}
