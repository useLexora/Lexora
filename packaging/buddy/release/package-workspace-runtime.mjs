import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { hashReleaseFile } from '../../../apps/buddy/platform/service/releaseSet.ts'
import { writeOutput } from '../../shared/cli-output.mjs'
import { workspaceRuntimeArtifact } from './artifacts.mjs'
import { assertNativeExecutable, nativeHostResources, prepareNativeHost } from './native-host.mjs'
import { resolveBuddyOutputPaths } from './output-paths.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { prepareSearchTools, resolveSearchTools } from './search-tools.mjs'
import { resolveBuildTarget } from './targets.mjs'

async function main() {
  const target = resolveBuildTarget()
  assert.equal(target.platform, 'linux', 'Build the workspace runtime on its target Linux platform')
  const { buddyRoot, build } = resolveBuddyOutputPaths()
  const { version } = readBuddyProductMetadata()
  const required = ['fileReader', 'processControl', 'terminal']
  const components = nativeHostResources(target).filter(component => required.includes(component.name))
  assert.equal(components.length, required.length)
  const targetDirectory = join(build.native, 'workspace-runtime')
  prepareNativeHost(target, components, { targetDirectory, staticRuntime: true })
  const search = await prepareSearchTools()
  const { path, name } = workspaceRuntimeArtifact(target.id)
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const staging = await mkdtemp(join(directory, '.build-'))
  try {
    const root = join(staging, 'runtime')
    await mkdir(root)
    for (const { binary } of components) {
      const source = join(targetDirectory, target.rustTarget, 'release', binary)
      assertNativeExecutable(await readFile(source), target, binary)
      assert.doesNotMatch(execFileSync('readelf', ['-lW', source], { encoding: 'utf8' }), /^\s*INTERP\s/m, `${binary} requires a system dynamic loader`)
      await cp(source, join(root, binary))
    }
    const searchFiles = resolveSearchTools(target.platform, target.architecture).flatMap(tool => [
      tool.binary,
      ...tool.licenses.map(license => `licenses/${tool.name}/${license}`),
    ])
    for (const file of searchFiles) {
      const destination = join(root, 'search-tools', file)
      await mkdir(dirname(destination), { recursive: true })
      await cp(join(search, file), destination, { dereference: true })
    }
    await cp(new URL('../../../LICENSE', import.meta.url), join(root, 'LICENSE'))
    await writeFile(join(root, 'target'), `${target.id}\n`)
    await writeFile(join(root, 'version'), `${version}\n`)
    const files = [...components.map(component => component.binary), 'LICENSE', 'target', 'version', ...searchFiles.map(file => `search-tools/${file}`)].sort()
    const checksums = await Promise.all(files.map(async path => `${await hashReleaseFile(join(root, path))}  ${path}`))
    await writeFile(join(root, 'files.sha256'), `${checksums.join('\n')}\n`)
    const { sourceDateEpoch } = JSON.parse(await readFile(join(buddyRoot, 'buddy.version.json'), 'utf8'))
    const archive = join(staging, name)
    execFileSync('tar', ['--sort=name', `--mtime=@${sourceDateEpoch}`, '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX', '-czf', archive, '-C', root, '.'])
    const sha256 = await hashReleaseFile(archive)
    await writeFile(`${archive}.sha256`, `${sha256}  ${name}\n`)
    await rename(archive, path)
    await rename(`${archive}.sha256`, join(directory, `${name}.sha256`))
    writeOutput(path)
  }
  finally {
    await rm(staging, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
