import type { Api, Model, StreamOptions, TranscriptContext } from '@earendil-works/pi-ai'
import process from 'node:process'
import { loadBinding } from '../agent/native/binding'

interface ProviderPost {
  url: string
  body: string
  headers: Record<string, string>
}

export type NativeChatOptions = StreamOptions & {
  azureBaseUrl?: string
  azureResourceName?: string
  azureDeploymentName?: string
  azureApiVersion?: string
  region?: string
  profile?: string
  bearerToken?: string
  accessToken?: string
  project?: string
  location?: string
}

async function vertexToken(options: NativeChatOptions) {
  if (options.apiKey || options.accessToken)
    return options.accessToken
  const { GoogleAuth } = await import('google-auth-library')
  const auth = new GoogleAuth({
    keyFile: options.env?.GOOGLE_APPLICATION_CREDENTIALS,
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  })
  const token = await auth.getAccessToken()
  if (!token)
    throw new Error('Google Cloud credentials did not yield an access token')
  return token
}

function bedrockSigner(options: NativeChatOptions, region: string) {
  const env = options.env
  const profile = options.profile || env?.AWS_PROFILE
  return async ({ url, headers, body }: ProviderPost) => {
    const [{ defaultProvider }, { SignatureV4 }, { Sha256Node }] = await Promise.all([
      import('@aws-sdk/credential-provider-node'),
      import('@smithy/signature-v4'),
      import('@smithy/core/checksum'),
    ])
    const credentials = !profile && env?.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN }
      : defaultProvider({ profile })
    const signer = new SignatureV4({ credentials, service: 'bedrock', region, sha256: Sha256Node })
    const endpoint = new URL(url)
    const signed = await signer.sign({
      method: 'POST',
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      path: endpoint.pathname,
      query: Object.fromEntries(endpoint.searchParams),
      headers: { ...headers, host: endpoint.host },
      body,
    })
    // The Rust HTTP client sets Host from the validated URL.
    const { host: _, ...result } = signed.headers
    return result
  }
}

// Only pass protocol fields to the worker. In particular, callbacks, telemetry,
// AWS credential chains and unrelated environment keys never cross the pipe.
const protocolOptions = [
  'apiKey',
  'temperature',
  'samplingParams',
  'maxTokens',
  'reasoning',
  'toolChoice',
  'cacheRetention',
  'sessionId',
  'metadata',
  'maxRetries',
  'maxRetryDelayMs',
  'noRetryStatuses',
  'thinkingBudgets',
  'thinkingDisplay',
  'thinking',
  'interleavedThinking',
  'reasoningEffort',
  'reasoningSummary',
  'textVerbosity',
  'serviceTier',
  'strict',
  'topK',
  'topP',
  'debug',
  'accountId',
  'requestMetadata',
]

export async function prepareNativeRequest(target: Model<Api>, _context: TranscriptContext, options: NativeChatOptions) {
  let model = target
  const fields: Record<string, unknown> = {}
  for (const key of protocolOptions) {
    if (Object.hasOwn(options, key))
      fields[key] = (options as Record<string, unknown>)[key]
  }
  if (options.timeoutMs && options.timeoutMs > 0)
    fields.progressTimeoutMs = options.timeoutMs
  const env = (key: string) => options.env?.[key] || process.env[key] || undefined
  let sign: ReturnType<typeof bedrockSigner> | undefined
  let deployment: string | undefined

  if (model.provider === 'cloudflare-ai-gateway' || model.provider === 'cloudflare-workers-ai')
    model = { ...model, baseUrl: model.baseUrl.replace(/\{(CLOUDFLARE_ACCOUNT_ID|CLOUDFLARE_GATEWAY_ID)\}/g, (pattern, key) => options.env?.[key] ?? pattern) }
  if (model.api === 'azure-openai-responses' || (model.provider === 'azure' && model.api === 'openai-completions')) {
    const resource = options.azureResourceName || env('AZURE_OPENAI_RESOURCE_NAME')
    const base = options.azureBaseUrl?.trim() || env('AZURE_OPENAI_BASE_URL')?.trim() || (resource ? `https://${resource}.openai.azure.com/openai/v1` : model.baseUrl)
    model = { ...model, baseUrl: loadBinding().azureUrl(base) }
    fields.azureApiVersion = options.azureApiVersion || env('AZURE_OPENAI_API_VERSION')
    const aliases = new Map(env('AZURE_OPENAI_DEPLOYMENT_NAME_MAP')?.split(',').flatMap((pair) => {
      const [id, name] = pair.split('=', 2).map(part => part.trim())
      return id && name ? [[id, name] as const] : []
    }))
    fields.azureDeploymentName = options.azureDeploymentName || aliases.get(model.id) || model.id
    if (model.api === 'openai-completions' && fields.azureDeploymentName !== model.id)
      deployment = fields.azureDeploymentName as string
  }
  if (model.api === 'google-vertex') {
    fields.accessToken = await vertexToken(options)
    fields.project = options.project || env('GOOGLE_CLOUD_PROJECT') || env('GCLOUD_PROJECT')
    fields.location = options.location || env('GOOGLE_CLOUD_LOCATION')
  }
  if (model.api === 'bedrock-converse-stream') {
    const region = model.id.match(/^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/)?.[1]
      || options.region || env('AWS_REGION') || env('AWS_DEFAULT_REGION')
      || model.baseUrl.match(/^https:\/\/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com/)?.[1] || 'us-east-1'
    if (/^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com\/?$/.test(model.baseUrl))
      model = { ...model, baseUrl: `https://bedrock-runtime.${region}.amazonaws.com` }
    fields.region = region
    fields.env = { AWS_BEDROCK_FORCE_CACHE: env('AWS_BEDROCK_FORCE_CACHE') }
    fields.bearerToken = options.bearerToken || options.apiKey || env('AWS_BEARER_TOKEN_BEDROCK')
    if (!fields.bearerToken)
      sign = bedrockSigner(options, region)
  }
  fields.runtime = `${process.platform}; node/${process.version}; ${process.arch}`
  fields.identity = options.identity
  fields.headers = options.headers
  return { model, fields, sign, deployment }
}
