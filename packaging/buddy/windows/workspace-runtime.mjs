import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { listWslDistributions, prepareReleasedWslRuntime, prepareWslWorkspaceRuntime, probeWslIdentity, startWslFileService } from '../../../apps/buddy/platform/linuxWorkspace/workspaceRuntime.ts'
import { readBuddyProductMetadata } from '../release/release-metadata.mjs'

function requiredLocalAppData() {
  if (!process.env.LOCALAPPDATA || process.platform !== 'win32')
    throw new Error('WSL_REQUIRES_WINDOWS')
  return process.env.LOCALAPPDATA
}

async function main() {
  const { values } = parseArgs({
    options: {
      'list': { type: 'boolean' },
      'distribution-id': { type: 'string' },
      'archive': { type: 'string' },
      'sha256': { type: 'string' },
      'serve-files': { type: 'string' },
    },
  })
  if (values.list) {
    process.stdout.write(`${JSON.stringify(await listWslDistributions())}\n`)
  }
  else {
    const { archive, sha256, 'distribution-id': distributionId } = values
    if (!distributionId || (archive && !sha256))
      throw new Error('Usage: workspace-runtime.mjs --list | --distribution-id <id> [--archive <path> --sha256 <trusted digest>] [--serve-files <profile UUID>]')
    const bootstrap = await readFile(new URL('../../../apps/buddy/platform/linuxWorkspace/workspace-runtime.sh', import.meta.url), 'utf8')
    const { workspaceRuntimeVersion: version } = readBuddyProductMetadata()
    const identity = sha256 ? await probeWslIdentity(distributionId, bootstrap) : undefined
    const runtime = identity && sha256
      ? await prepareWslWorkspaceRuntime({
          identity,
          bootstrap,
          release: { version, target: identity.target, sha256 },
          getArchive: async () => {
            if (!archive)
              throw new Error('The workspace runtime is missing. Supply its verified release archive.')
            return archive
          },
        })
      : await prepareReleasedWslRuntime({
          distributionId,
          bootstrap,
          version,
          directory: join(requiredLocalAppData(), 'Lexora', 'Cache', 'workspace-runtime'),
          signal: new AbortController().signal,
        })
    if (values['serve-files']) {
      const child = await startWslFileService(runtime, values['serve-files'], bootstrap)
      child.on('error', () => {
        process.exitCode = 1
      })
      child.on('close', (code) => {
        process.exitCode = code ?? 1
      })
      process.stdin.pipe(child.stdin)
      child.stdin.on('error', () => {
        process.stdin.unpipe(child.stdin)
        process.stdin.pause()
      })
      child.stdout.pipe(process.stdout)
      child.stderr.pipe(process.stderr)
    }
    else {
      process.stdout.write(`${JSON.stringify(runtime)}\n`)
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
