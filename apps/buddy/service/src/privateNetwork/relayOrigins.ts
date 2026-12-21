interface RelayEnvironment {
  LEXORA_CLOUD_ORIGIN?: string
  LEXORA_RELAY_ORIGIN?: string
}

declare const __LEXORA_DEV_RELAY__: RelayEnvironment | undefined

function origin(value: string, allowLoopbackHttp = false) {
  const url = URL.parse(value)
  if (!url || url.origin !== value || url.port === '0' || !(url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && url.hostname === '127.0.0.1')))
    throw new Error('Invalid relay development origin')
  return url.origin
}

export function resolveRelayOrigins(development?: RelayEnvironment) {
  if (!development)
    return { cloud: 'https://cloud.uselexora.app', relay: 'https://relay.uselexora.app' }
  return {
    cloud: origin(development.LEXORA_CLOUD_ORIGIN ?? 'http://127.0.0.1:9080', true),
    relay: origin(development.LEXORA_RELAY_ORIGIN ?? 'https://127.0.0.1:8443'),
  }
}

export const relayOrigins = resolveRelayOrigins(typeof __LEXORA_DEV_RELAY__ === 'undefined' ? undefined : __LEXORA_DEV_RELAY__)
