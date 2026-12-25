import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveBuddySession } from '../../../../platform/native/nativeHost'
import { startStorageWorker } from '../runStorageWorker'

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd(), isPackaged: false } }))
vi.mock('node:worker_threads', async importOriginal => ({
  ...await importOriginal<typeof import('node:worker_threads')>(),
  Worker: class {
    options: unknown

    constructor(_file: URL, options: unknown) {
      this.options = options
    }
  },
}))

afterEach(() => vi.unstubAllEnvs())

it('gives migration and snapshot workers the bundled session addon before the service starts', () => {
  vi.stubEnv('LEXORA_BUDDY_SESSION', 'external-override')
  const binding = resolveBuddySession({ appPath: process.cwd(), resourcesPath: '', isPackaged: false })
  for (const workerData of [{ locationPath: 'location.json' }, { kind: 'snapshot' }]) {
    expect(startStorageWorker(workerData)).toMatchObject({
      options: { env: { LEXORA_BUDDY_SESSION: binding }, workerData },
    })
  }
  expect(process.env.LEXORA_BUDDY_SESSION).toBe('external-override')
})
