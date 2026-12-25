import type { LoginOptions, ModelAuth, OAuthCredential, ProviderAuthInteraction } from '../../agent/contracts/ai'
import type { BrowserFlow } from './browser'
import type { Fields, Payload } from './transport'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { authorizeBrowser } from './browser'
import { copilotBase, copilotToken, loginCopilot } from './copilot'
import { authorizeDevice, https, post, request, required, seconds, unwrap } from './transport'

// Registered public-client identifiers and endpoints for the same grants as
// the pinned provider catalog. No application secret is stored in the client.
const openai = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const direct = 'chatgpt.tokens.use.direct'
const oidc = 'openid profile email offline_access'
const radius = 'https://radius.pi.dev/v1/oauth'
const radiusScope = 'gateway offline_access'

const grants = {
  'openai': { client: 'dynamic_agent_client', token: `${openai}/api/accounts/oauth/token`, margin: 180 },
  'openai-codex': { client: 'app_EMoamEEZ73f0CkXaXp7hrann', token: `${openai}/oauth/token`, margin: 0 },
  'anthropic': { client: '9d1c250a-e61b-44d9-88ed-5944d1962f5e', token: 'https://platform.claude.com/v1/oauth/token', margin: 300 },
  'radius': { client: 'pi-gateway', token: `${radius}/token`, margin: 60 },
  'kimi-coding': { client: '17e5f671-d194-4dfb-9706-5516cb48c098', token: 'https://auth.kimi.com/api/oauth/token', margin: 0 },
  'xai': { client: 'b1a00492-073a-47ea-816f-4c329264a828', token: 'https://auth.x.ai/oauth2/token', margin: 300 },
}

type Grant = keyof typeof grants
type Browser = 'openai' | 'openai-codex' | 'anthropic' | 'radius'

function codexAccount(value: string) {
  const part = required(value.split('.')[1], 'account')
  const claims = z.object({ 'https://api.openai.com/auth': z.object({ chatgpt_account_id: z.string().min(1) }) })
  try {
    return claims.parse(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))['https://api.openai.com/auth'].chatgpt_account_id
  }
  catch {
    throw new Error('Missing Codex account ID')
  }
}

function credential(id: Grant, data: Payload, client?: string, previous?: OAuthCredential): OAuthCredential {
  const access = required(data.access_token, 'access_token')
  const refresh = required(id === 'xai' && data.refresh_token === undefined ? previous?.refresh : data.refresh_token, 'refresh_token')
  const lifetime = seconds(id === 'xai' && data.expires_in === undefined ? 3600 : data.expires_in)
  const expires = Date.now() + (lifetime - grants[id].margin) * 1000
  const base = { type: 'oauth' as const, access, refresh, expires }
  switch (id) {
    case 'openai': {
      if (!previous)
        required(data.id_token, 'id_token')
      const scopes = required(data.scope, 'scope').trim().split(/\s+/)
      if (!scopes.includes(direct))
        throw new Error('Missing required ChatGPT token scope')
      return { ...base, scopes, clientId: required(client, 'client_id') }
    }
    case 'openai-codex': return { ...base, accountId: codexAccount(access) }
    case 'radius': return { ...base, scope: data.scope }
    default: return base
  }
}

async function token(id: Grant, params: Fields, signal: AbortSignal, previous?: OAuthCredential) {
  if (id === 'openai')
    params.resource = resource
  const retries = id === 'kimi-coding' && previous ? 3 : 0
  for (let attempt = 0; ; attempt++) {
    if (attempt)
      await sleep(1000 * 2 ** (attempt - 1), undefined, { signal })
    const result = await request(grants[id].token, signal, post(params, id === 'anthropic')).catch((error) => {
      if (signal.aborted || attempt >= retries)
        throw error
    })
    if (!result)
      continue
    if (attempt < retries && (result.response.status === 429 || result.response.status >= 500))
      continue
    return credential(id, unwrap(result), params.client_id, previous)
  }
}

async function mintMeta(refresh: string, signal: AbortSignal): Promise<OAuthCredential> {
  const data = unwrap(await request('https://api.meta.ai/muse-code/key', signal, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${refresh}`, 'Content-Type': 'application/json', 'x-api-version': '1.0.0' },
    body: '{}',
  }))
  if (!data.api_key && data.action_url)
    throw new Error(`Complete Meta account setup at ${https(data.action_url)}`)
  return { type: 'oauth', access: required(data.api_key, 'api_key'), refresh, expires: Date.now() + 86_400_000 }
}

async function browserConfig(id: Browser, signal: AbortSignal, copy: boolean, options?: LoginOptions): Promise<BrowserFlow> {
  const client_id = grants[id].client
  const agent = options?.agentName || 'Lexora'
  switch (id) {
    case 'openai': {
      const device = z.uuid().parse(options?.getDeviceId?.())
      return {
        endpoint: `${openai}/api/accounts/authorize`,
        redirect: 'http://127.0.0.1:1455/auth/callback',
        requireFullUrl: true,
        params: {
          client_id,
          resource,
          scope: `${oidc} resource.invoke ${direct}`,
          nonce: randomUUID(),
          agent_name_hint: agent,
          ext_agent_host_id: `urn:uuid:${device.toLowerCase()}`,
        },
      }
    }
    case 'openai-codex': return {
      endpoint: `${openai}/oauth/authorize`,
      redirect: 'http://localhost:1455/auth/callback',
      params: { client_id, scope: oidc, originator: agent, id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true' },
    }
    case 'anthropic': return {
      endpoint: 'https://claude.ai/oauth/authorize',
      redirect: copy ? 'https://platform.claude.com/oauth/code/callback' : 'http://localhost:53692/callback',
      manualOnly: copy,
      dynamicPortFallback: true,
      params: { client_id, code: 'true', scope: 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload' },
    }
    case 'radius': return {
      endpoint: https(unwrap(await request(radius, signal)).authorizationEndpoint),
      redirect: 'http://127.0.0.1:1456/oauth/callback',
      params: { client_id, scope: radiusScope, handoff: 'url' },
    }
  }
}

async function codeFlow(id: Browser, input: ProviderAuthInteraction, options?: LoginOptions) {
  const { signal } = input
  const alternate = id === 'anthropic' ? 'copy_code' : id === 'radius' ? 'device-code' : 'device_code'
  const method = id === 'openai'
    ? 'browser'
    : await input.prompt({
        type: 'select',
        message: 'Select a sign-in method',
        options: [{ id: 'browser', label: 'Browser login' }, { id: alternate, label: id === 'anthropic' ? 'Copy code' : 'Device code' }],
      })
  if (method !== 'browser' && method !== alternate)
    throw new Error('Unknown sign-in method')
  const { client } = grants[id]
  if (method === 'device-code' && id === 'radius') {
    const data = await authorizeDevice(input, { client, start: `${radius}/device`, token: grants.radius.token, scope: radiusScope, immediate: true })
    return credential(id, data)
  }
  if (method === 'device_code' && id === 'openai-codex') {
    const grant = await authorizeDevice(input, {
      client,
      start: `${openai}/api/accounts/deviceauth/usercode`,
      token: `${openai}/api/accounts/deviceauth/token`,
      codex: true,
      json: true,
      immediate: true,
    })
    return token(id, {
      grant_type: 'authorization_code',
      client_id: client,
      redirect_uri: `${openai}/deviceauth/callback`,
      code: required(grant.authorization_code, 'authorization_code'),
      code_verifier: required(grant.code_verifier, 'code_verifier'),
    }, signal)
  }
  const code = await authorizeBrowser(input, await browserConfig(id, signal, method === 'copy_code', options))
  return token(id, {
    grant_type: 'authorization_code',
    client_id: id === 'openai' ? required(code.client, 'client_id') : client,
    code: code.code,
    code_verifier: code.verifier,
    redirect_uri: code.redirect,
    ...id === 'anthropic' ? { state: code.state } : {},
  }, signal)
}

export async function login(id: string, input: ProviderAuthInteraction, options?: LoginOptions): Promise<OAuthCredential> {
  input.signal.throwIfAborted()
  switch (id) {
    case 'anthropic':
    case 'openai':
    case 'openai-codex':
    case 'radius': return codeFlow(id, input, options)
    case 'github-copilot': return loginCopilot(input)
    case 'openrouter': {
      // OpenRouter has no state field, so bind the response to a one-use path.
      const grant = await authorizeBrowser(input, {
        endpoint: 'https://openrouter.ai/auth',
        redirect: `http://127.0.0.1:0/oauth/callback/${randomUUID()}`,
        randomPath: true,
      })
      const data = unwrap(await request('https://openrouter.ai/api/v1/auth/keys', input.signal, post({
        code: grant.code,
        code_verifier: grant.verifier,
        code_challenge_method: 'S256',
      }, true)))
      return { type: 'oauth', access: required(data.key, 'key'), refresh: '', expires: Number.MAX_SAFE_INTEGER }
    }
    case 'meta': {
      const data = await authorizeDevice(input, {
        client: '1031625952748946',
        start: 'https://auth.meta.com/oidc/device/authorization/',
        token: 'https://auth.meta.com/oidc/device/token/',
      })
      return mintMeta(required(data.access_token, 'access_token'), input.signal)
    }
    case 'kimi-coding': return credential(id, await authorizeDevice(input, { ...grants[id], start: 'https://auth.kimi.com/api/oauth/device_authorization' }))
    case 'xai': return credential(id, await authorizeDevice(input, {
      ...grants[id],
      start: 'https://auth.x.ai/oauth2/device/code',
      scope: `${oidc} grok-cli:access api:access`,
    }))
    default: throw new Error('Unsupported OAuth provider')
  }
}

export async function refresh(id: string, previous: OAuthCredential, signal: AbortSignal) {
  signal.throwIfAborted()
  if (id === 'openrouter')
    return previous
  const secret = required(previous.refresh, 'refresh_token')
  if (id === 'meta')
    return mintMeta(secret, signal)
  if (id === 'github-copilot')
    return copilotToken(secret, previous.enterpriseUrl, signal)
  if (!Object.hasOwn(grants, id))
    throw new Error('Unsupported OAuth provider')
  const provider = id as Grant
  return token(provider, {
    grant_type: 'refresh_token',
    refresh_token: secret,
    client_id: provider === 'openai' ? required(previous.clientId, 'client_id') : grants[provider].client,
  }, signal, previous)
}

export function toAuth(id: string, value: OAuthCredential): ModelAuth {
  const apiKey = required(value.access, 'access_token')
  if (id === 'kimi-coding')
    return { headers: { Authorization: `Bearer ${apiKey}` } }
  if (id === 'github-copilot')
    return { apiKey, baseUrl: copilotBase(apiKey, value.enterpriseUrl) }
  return { apiKey }
}
