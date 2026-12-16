import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const zstd = '/usr/bin/zstd'

export async function* rebuildArchPackage(base: string, patch: string, directory: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reference = join(directory, 'base.tar')
  await promisify(execFile)(zstd, ['-qd', base, '-o', reference], { signal, env: {} })
  signal.throwIfAborted()
  const decoder = spawn(zstd, ['-qdc', `--patch-from=${reference}`, '-M1536MB', patch], { signal, env: {}, stdio: ['ignore', 'pipe', 'ignore'] })
  const encoder = spawn(zstd, ['-q', '-3', '-T1', '-c'], { signal, env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
  const completion = Promise.all([
    once(decoder, 'close'),
    once(encoder, 'close'),
    pipeline(decoder.stdout, encoder.stdin, { signal }),
  ]).then(([[decoded], [encoded]]) => {
    if (decoded !== 0 || encoded !== 0)
      throw new Error('UPDATE_DELTA_INVALID')
  })
  void completion.catch(error => encoder.stdout.destroy(error))
  try {
    yield* encoder.stdout
    await completion
  }
  finally {
    decoder.kill()
    encoder.kill()
    await completion.catch(() => {})
  }
}
