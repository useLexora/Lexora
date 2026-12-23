import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { hashReleaseFile } from '../../../apps/buddy/platform/service/releaseSet.ts'
import { writeOutput } from '../../shared/cli-output.mjs'
import { workspaceRuntimeArtifact } from './artifacts.mjs'
import { downloadGithubReleaseAsset } from './github-release-download.mjs'
import { assertNativeExecutable, nativeHostResources, prepareNativeHost } from './native-host.mjs'
import { resolveBuddyOutputPaths } from './output-paths.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { prepareSearchTools, resolveSearchTools } from './search-tools.mjs'
import { resolveBuildTarget } from './targets.mjs'

async function buildRuntime(target, version, root, archive) {
  const { buddyRoot, build } = resolveBuddyOutputPaths()
  const required = ['fileReader', 'processControl', 'terminal']
  const components = nativeHostResources(target).filter(component => required.includes(component.name))
  assert.equal(components.length, required.length)
  const targetDirectory = join(build.native, 'workspace-runtime')
  prepareNativeHost(target, components, { targetDirectory, staticRuntime: true })
  const search = await prepareSearchTools()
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
  execFileSync('tar', ['--sort=name', `--mtime=@${sourceDateEpoch}`, '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX', '-czf', archive, '-C', root, '.'])
}

async function main() {
  const { values } = parseArgs({ options: { 'release': { type: 'boolean' }, 'github-output': { type: 'string' } } })
  if (values['github-output'] && !values.release)
    throw new Error('Only release builds provide trusted workspace runtime inputs')
  const target = resolveBuildTarget()
  assert.equal(target.platform, 'linux', 'Build the workspace runtime on its target Linux platform')
  const metadata = readBuddyProductMetadata()
  const { workspaceRuntimeVersion: version, workspaceRuntimeAssets, releaseRepo } = metadata
  const { path, name } = workspaceRuntimeArtifact(target.id, { metadata })
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const staging = await mkdtemp(join(directory, '.build-'))
  try {
    const archive = join(staging, name)
    if (values.release && workspaceRuntimeAssets) {
      const asset = workspaceRuntimeAssets[target.id]
      const bytes = await downloadGithubReleaseAsset(`https://github.com/${releaseRepo}/releases/download/v${version}`, name)
      assert.equal(bytes.length, asset.size, `Unexpected size for ${name}`)
      assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, `Unexpected digest for ${name}`)
      await writeFile(archive, bytes)
    }
    else {
      await buildRuntime(target, version, join(staging, 'runtime'), archive)
    }
    const sha256 = await hashReleaseFile(archive)
    if (values.release) {
      const manifest = execFileSync('tar', ['-xOzf', archive, './files.sha256'])
      const manifestSha256 = createHash('sha256').update(manifest).digest('hex')
      if (workspaceRuntimeAssets)
        assert.equal(manifestSha256, workspaceRuntimeAssets[target.id].manifestSha256, `Unexpected manifest for ${name}`)
      if (values['github-output']) {
        const pin = { version, target: target.id, sha256, manifestSha256, size: (await stat(archive)).size }
        await appendFile(values['github-output'], `${target.id}=${JSON.stringify(pin)}\n`)
      }
    }
    await writeFile(`${archive}.sha256`, `${sha256}  ${name}\n`)
    await rename(archive, path)
    await rename(`${archive}.sha256`, `${path}.sha256`)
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
