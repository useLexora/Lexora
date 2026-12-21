import type * as FsModule from 'node:fs'
import * as nodeFs from 'node:fs'
import { createRequire } from 'node:module'
import process from 'node:process'

type RawFs = typeof FsModule

function loadRawFs(): RawFs {
  if (!process.versions.electron)
    return nodeFs
  try {
    const require = createRequire(import.meta.url)
    return require('original-fs') as RawFs
  }
  catch {
    return nodeFs
  }
}

export const rawFs: RawFs = loadRawFs()
export const rawFsPromises: RawFs['promises'] = rawFs.promises
