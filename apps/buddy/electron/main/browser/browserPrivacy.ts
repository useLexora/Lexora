import type { BrowserObservedElement } from '../../../shared/browser'
import { isSensitiveBrowserParameter } from '../../../shared/browser/browserUrlPrivacy'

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

export const SENSITIVE_FIELD_PATTERN = /\b(?:password|passphrase|passwd|pwd|credential|otp|totp|2fa|mfa)\b|\b(?:one[-_\s]?time|verification|authentication|auth|security)[-_\s]?(?:password|passcode|code)\b|\b(?:api[-_\s]?(?:key|token)|access[-_\s]?token|refresh[-_\s]?token|personal[-_\s]?access[-_\s]?token|bearer[-_\s]?token|client[-_\s]?secret|secret[-_\s]?(?:key|token)|token)\b|\b(?:credit[-_\s]?card|card[-_\s]?(?:number|no|holder|expiry|expiration|security|verification)|cc[-_\s]?(?:number|name|exp|csc)|cvv|cvc|csc)\b|密码|口令|验证码|动态码|一次性(?:密码|口令|验证码)|令牌|密钥|银行卡|卡号|持卡人|有效期|安全码|支付密码/i

export function classifyBrowserAuthenticationField(field: {
  autocomplete: string
  label: string
  maxLength: number
  type: string
}): 'password' | 'otp' | undefined {
  const type = field.type.trim().toLowerCase() || 'text'
  const tokens = field.autocomplete.trim().toLowerCase().split(/\s+/)
  const label = field.label.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ')
  if (tokens.some(token => token === 'new-password' || token.startsWith('cc-') || token.startsWith('transaction-'))
    || /\b(?:new|repeat|confirm|reset|change|retype|create|register|signup|token|secret|payment|pay|card|cc|csc|cvc|cvv|pin)\b|\b(?:api|private|secret)\s*key\b|新密码|设置密码|确认密码|重复密码|再次输入|支付|交易|卡号|持卡人|银行卡|有效期|安全码|令牌|密钥/i.test(label)) {
    return undefined
  }
  if (tokens.includes('one-time-code')) {
    if (!tokens.includes('current-password') && ['text', 'tel', 'number'].includes(type) && (field.maxLength === -1 || field.maxLength >= 4))
      return 'otp'
    return undefined
  }
  if (type === 'password' && !/\b(?:otp|totp|2fa|mfa|verification code|one time)\b|验证码|一次性|动态码/i.test(label))
    return 'password'
  return undefined
}

export function projectBrowserObservedValue(
  input: BrowserFieldObservationInput,
): BrowserObservedValue {
  const type = input.attributes?.get('type')?.trim().toLowerCase()
  const valueRole = isBrowserValueRole(input.role)
  const explicitField = input.protectedField || type === 'file' || type === 'password' || input.attributes?.has('autocomplete')
  if (!valueRole && !explicitField)
    return {}
  if (type === 'file' || isSensitiveBrowserField(input)) {
    const value = input.hasValue ? readObservedValue(input.value) : undefined
    return {
      inputMode: 'human',
      valueState: (input.hasValue && value !== '') || input.attributes?.get('value') ? 'redacted' : 'empty',
    }
  }
  if (!valueRole || !input.hasValue)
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
      if (isSensitiveBrowserParameter(key, value))
        continue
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
    token.startsWith('cc-') || token.startsWith('transaction-') || SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)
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
  ].filter((value): value is string => Boolean(value)).join(' ').normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
  return SENSITIVE_FIELD_PATTERN.test(metadata) || /\b(?:pin|secret|passcode|payment)\b|交易密码/i.test(metadata)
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
