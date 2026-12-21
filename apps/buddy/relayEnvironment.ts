import { fileURLToPath } from 'node:url'
import { loadEnv } from 'vite'

export function relayEnvironment(mode: string) {
  if (mode !== 'development')
    return { __LEXORA_DEV_RELAY__: 'undefined' }
  const { LEXORA_CLOUD_ORIGIN, LEXORA_RELAY_ORIGIN } = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), ['LEXORA_CLOUD_ORIGIN', 'LEXORA_RELAY_ORIGIN'])
  return { __LEXORA_DEV_RELAY__: JSON.stringify({ LEXORA_CLOUD_ORIGIN, LEXORA_RELAY_ORIGIN }) }
}
