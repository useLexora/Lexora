import type { OAuthCredential, ProviderAuthInteraction } from '../../agent/contracts/ai'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { builtinModels } from '../nativeCatalog'
import { authorizeDevice, https, request, required, seconds, unwrap } from './transport'

const headers = {
  'User-Agent': 'GitHubCopilotChat/0.35.0',
  'Editor-Version': 'vscode/1.107.0',
  'Editor-Plugin-Version': 'copilot-chat/0.35.0',
  'Copilot-Integration-Id': 'vscode-chat',
}

function enterprise(value: unknown) {
  if (!value)
    return
  const address = required(value, 'enterpriseUrl').trim()
  const url = new URL(https(address.includes('://') ? address : `https://${address}`))
  if (url.port || !url.hostname.includes('.'))
    throw new Error('Invalid GitHub Enterprise host')
  return url.hostname
}

const individual = 'https://api.individual.githubcopilot.com'

export function copilotBase(access: string, domain: unknown) {
  const hostname = access.match(/(?:^|;)proxy-ep=([^;]+)/)?.[1]?.replace(/^proxy\./, 'api.')
  const host = enterprise(domain)
  if (hostname) {
    if (!/^[\da-z.-]+$/i.test(hostname) || !(hostname.endsWith('.githubcopilot.com') || (host && hostname.endsWith(`.${host}`))))
      throw new Error('Invalid Copilot proxy endpoint')
    return `https://${hostname}`
  }
  return host ? `https://copilot-api.${host}` : individual
}

const accountModel = z.object({
  id: z.string(),
  capabilities: z.object({ type: z.string().optional(), supports: z.object({ tool_calls: z.boolean().optional() }).nullish() }).nullish(),
  policy: z.object({ state: z.string().optional() }).nullish(),
  model_picker_enabled: z.boolean().nullish(),
})

async function catalogRequest(endpoint: string, options: RequestInit, signal: AbortSignal, retry: boolean) {
  const timed = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  for (let attempt = 0; ; attempt++) {
    const result = await request(endpoint, timed, options)
    if (!retry || result.response.status !== 429 || attempt >= 2)
      return result
    const delay = Number(result.response.headers.get('retry-after') ?? 1)
    await sleep(Math.min(5000, Math.max(1000, delay * 1000)), undefined, { signal: timed })
  }
}

export async function copilotToken(refresh: string, domain: unknown, signal: AbortSignal, login?: ProviderAuthInteraction): Promise<OAuthCredential> {
  const enterpriseUrl = enterprise(domain)
  const token = unwrap(await request(`https://api.${enterpriseUrl ?? 'github.com'}/copilot_internal/v2/token`, signal, {
    headers: { ...headers, Authorization: `Bearer ${refresh}` },
  }))
  const access = required(token.token, 'token')
  const expires = seconds(token.expires_at) * 1000 - 300_000
  const base = copilotBase(access, enterpriseUrl)
  const auth = { ...headers, Authorization: `Bearer ${access}` }
  const response = unwrap(await catalogRequest(`${base}/models`, {
    headers: { ...auth, 'X-GitHub-Api-Version': '2026-06-01' },
  }, signal, !!login))
  const rows = z.array(z.unknown()).parse(response.data).flatMap((entry) => {
    const result = accountModel.safeParse(entry)
    return result.success && result.data.capabilities?.supports?.tool_calls !== false ? [result.data] : []
  })
  const enabled = rows.filter(row => row.policy?.state !== 'disabled')
  const picker = enabled.filter(row => row.model_picker_enabled)
  const fallback = base === individual && !picker.length
  const available = new Set((fallback ? enabled.filter(row => row.policy?.state === 'enabled') : picker).map(row => row.id))
  if (login) {
    const known = new Set(builtinModels('github-copilot').map(row => row.id))
    const policies = enabled.filter(row => row.policy?.state === 'unconfigured' && (fallback || row.model_picker_enabled) && known.has(row.id))
    if (policies.length)
      login.notify({ type: 'progress', message: 'Enabling Copilot models' })
    for (const { id } of policies) {
      try {
        const { response } = await catalogRequest(`${base}/models/${encodeURIComponent(id)}/policy`, {
          method: 'POST',
          body: JSON.stringify({ state: 'enabled' }),
          headers: { ...auth, 'Content-Type': 'application/json', 'openai-intent': 'chat-policy', 'x-interaction-type': 'chat-policy' },
        }, signal, true)
        if (response.status === 429)
          break
        if (response.ok)
          available.add(id)
      }
      catch {
        signal.throwIfAborted()
      }
    }
  }
  return {
    type: 'oauth',
    refresh,
    access,
    expires,
    enterpriseUrl,
    availableModelIds: [...available],
    availableClassifierModelIds: enabled.filter(row => row.capabilities?.type === 'decisions').map(row => row.id),
  }
}

export async function loginCopilot(input: ProviderAuthInteraction) {
  const domain = enterprise((await input.prompt({ type: 'text', message: 'GitHub Enterprise URL/domain (blank for github.com)', placeholder: 'company.ghe.com' })).trim())
  const origin = `https://${domain ?? 'github.com'}`
  const grant = await authorizeDevice(input, {
    client: 'Iv1.b507a08c87ecfe98',
    scope: 'read:user',
    start: `${origin}/login/device/code`,
    token: `${origin}/login/oauth/access_token`,
    userAgent: headers['User-Agent'],
  })
  return copilotToken(required(grant.access_token, 'access_token'), domain, input.signal, input)
}
