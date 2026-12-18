import type { BrowserObservedElement } from '../../../shared/browser'

type BrowserObservedValue = Pick<
  BrowserObservedElement,
  'inputMode' | 'value' | 'valueState'
>

export interface BrowserFieldObservationInput {
  attributes?: ReadonlyMap<string, string>
  description: string
  hasValue: boolean
  name: string
  protectedField: boolean
  role: string
  value: unknown
}

const VALUE_ROLES = new Set([
  'combo-box',
  'list-box',
  'search-box',
  'slider',
  'spin-button',
  'textbox',
])

const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  'current-password',
  'new-password',
  'one-time-code',
])

const SENSITIVE_FIELD_PATTERN = /\b(?:password|passphrase|passwd|pwd|credential|otp|totp|2fa|mfa)\b|\b(?:one[-_\s]?time|verification|authentication|auth|security)[-_\s]?(?:password|passcode|code)\b|\b(?:api[-_\s]?(?:key|token)|access[-_\s]?token|refresh[-_\s]?token|personal[-_\s]?access[-_\s]?token|bearer[-_\s]?token|client[-_\s]?secret|secret[-_\s]?(?:key|token)|token)\b|\b(?:credit[-_\s]?card|card[-_\s]?(?:number|no|holder|expiry|expiration|security|verification)|cc[-_\s]?(?:number|name|exp|csc)|cvv|cvc|csc)\b|密码|口令|验证码|动态码|一次性(?:密码|口令|验证码)|令牌|密钥|银行卡|卡号|持卡人|有效期|安全码|支付密码/i

export function projectBrowserObservedValue(
  input: BrowserFieldObservationInput,
): BrowserObservedValue {
  if (!isBrowserValueRole(input.role))
    return {}
  if (isSensitiveBrowserField(input)) {
    const value = input.hasValue ? readObservedValue(input.value) : undefined
    return {
      inputMode: 'human',
      valueState: input.hasValue && value !== '' ? 'redacted' : 'empty',
    }
  }
  if (!input.hasValue)
    return {}

  const value = readObservedValue(input.value)
  if (value === undefined)
    return {}
  if (value.length === 0)
    return { valueState: 'empty' }
  return {
    value: value.slice(0, 4_096),
    valueState: 'present',
  }
}

export function isBrowserValueRole(role: string): boolean {
  return VALUE_ROLES.has(role)
}

const SENSITIVE_QUERY_PARAM_PATTERN = /(?:^|[_-])(?:token|key|secret|auth|authorization|pass|password|passwd|pwd|otp|code|session|sess|sid|cookie|sig|signature|sign|ticket|jwt|bearer|credential|nonce|state|csrf|xsrf|oauth|sso|email|phone|mobile|apikey|api_key|access_token|refresh_token|id_token|client_secret)(?:$|[_-])/i
const SENSITIVE_QUERY_VALUE_PATTERN = /^eyJ[\w-]+\.[\w-]+|^(?:sk|pk|ghp|gho|glpat|xox[baprs])[-_][\w-]{8,}/

export function redactBrowserRuntimeUrl(rawUrl: string): string {
  if (rawUrl === 'about:blank')
    return rawUrl
  const url = new URL(rawUrl)
  if (url.protocol === 'file:')
    return 'file:///[redacted]'
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Browser Runtime URL must use HTTP, HTTPS, or file')
  url.username = ''
  url.password = ''
  url.hash = ''
  if (url.search) {
    const kept = new URLSearchParams()
    for (const [key, value] of url.searchParams.entries()) {
      if (
        SENSITIVE_QUERY_PARAM_PATTERN.test(key)
        || SENSITIVE_QUERY_VALUE_PATTERN.test(value)
      ) {
        continue
      }
      kept.append(key, value)
    }
    const serialized = kept.toString()
    url.search = serialized ? `?${serialized}` : ''
  }
  return url.toString()
}

const DIAGNOSTIC_SECRET = /\b(?:bearer|basic)\s+\S+|(?:authorization|cookie|credential|pass(?:word|wd|phrase)|\bpwd|secret|token|(?:api|private)[-_]?key|session(?:[-_]?id)?|otp|\bcode)["'\\\s]*[:=]|\beyJ[\w-]+\.[\w-]+\.|(?:sk|ghp|gho|glpat|xox[baprs])[-_][\w-]{8,}/i

function containsDiagnosticSecret(value: string): boolean {
  return DIAGNOSTIC_SECRET.test(value.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))))
}

export function redactBrowserDiagnosticUrl(value: string): string {
  if (value === 'about:blank')
    return value
  const url = URL.parse(value)
  if (url?.protocol === 'file:')
    return 'file:///[redacted]'
  if (!url || !['https:', 'http:', 'ws:', 'wss:'].includes(url.protocol))
    return '[redacted]'
  const path = url.pathname.slice(0, 1_024)
  return (url.origin + (containsDiagnosticSecret(path) ? '/[redacted]' : path)).slice(0, 1_024)
}

export function redactBrowserDiagnosticText(value: string): string {
  const message = value.length > 2_048 ? `${value.slice(0, 2_047)}…` : value
  if (containsDiagnosticSecret(message))
    return '[redacted]'
  return message.replace(/(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, redactBrowserDiagnosticUrl).slice(0, 2_048)
}

function isSensitiveBrowserField(input: BrowserFieldObservationInput): boolean {
  if (input.protectedField)
    return true
  const type = input.attributes?.get('type')?.trim().toLowerCase()
  if (type === 'password')
    return true

  const autocomplete = input.attributes?.get('autocomplete')
    ?.trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean) ?? []
  if (autocomplete.some(token => (
    token.startsWith('cc-') || SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)
  ))) {
    return true
  }

  const metadata = [
    input.name,
    input.description,
    input.attributes?.get('name'),
    input.attributes?.get('id'),
    input.attributes?.get('label'),
    input.attributes?.get('aria-label'),
    input.attributes?.get('placeholder'),
  ].filter((value): value is string => Boolean(value)).join(' ').normalize('NFKC')
  return SENSITIVE_FIELD_PATTERN.test(metadata)
}

function readObservedValue(value: unknown): string | undefined {
  if (typeof value === 'string')
    return value
  if (typeof value === 'number' && Number.isFinite(value))
    return String(value)
  if (typeof value === 'boolean')
    return String(value)
  return undefined
}
