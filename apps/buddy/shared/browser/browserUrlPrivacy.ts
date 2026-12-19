const SENSITIVE_QUERY_PARAM_PATTERN = /(?:^|[_-])(?:token|key|secret|auth|authorization|pass|password|passwd|pwd|otp|code|session|sess|sid|cookie|sig|signature|sign|ticket|jwt|bearer|credential|nonce|state|csrf|xsrf|oauth|sso|email|phone|mobile|apikey|api_key|access_token|refresh_token|id_token|client_secret)(?:$|[_-])/i
const SENSITIVE_QUERY_VALUE_PATTERN = /^eyJ[\w-]+\.[\w-]+|^(?:sk|pk|ghp|gho|glpat|xox[baprs])[-_][\w-]{8,}/

export function isSensitiveBrowserParameter(key: string, value: string): boolean {
  return SENSITIVE_QUERY_PARAM_PATTERN.test(key.replace(/([a-z\d])([A-Z])/g, '$1_$2')) || SENSITIVE_QUERY_VALUE_PATTERN.test(value)
}
