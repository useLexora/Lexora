import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../../apps/buddy/shared/releases/workspaceRuntime.ts'
import { compareLexoraVersions, parseLexoraVersion } from '../../release/version.mjs'
import { writeOutput } from '../../shared/cli-output.mjs'
import { downloadGithubReleaseAsset } from './github-release-download.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'

const catalog = new URL('../../../apps/buddy/workspace-runtime.json', import.meta.url)
const { releaseRepo } = readBuddyProductMetadata()
const version = process.argv[2]
const { beta } = parseLexoraVersion(version)
const tag = `v${version}`
const base = `https://github.com/${releaseRepo}/releases/download/${tag}`
function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function verify(release, target) {
  const name = workspaceRuntimeArtifactName(version, target)
  const matches = release.assets.filter(asset => asset.name === name)
  assert.equal(matches.length, 1, name)
  const [asset] = matches
  assert.equal(asset.state, 'uploaded')
  assert.equal(asset.browser_download_url, `${base}/${name}`)
  const archive = await downloadGithubReleaseAsset(base, name)
  const sha256 = digest(archive)
  assert.equal(asset.digest, `sha256:${sha256}`)
  assert.equal(asset.size, archive.length)
  const read = path => execFileSync('tar', ['-xzOf', '-', `./${path}`], { input: archive, maxBuffer: 64 * 1024 })
  assert.equal(read('version').toString(), `${version}\n`)
  assert.equal(read('target').toString(), `${target}\n`)
  const manifest = read('files.sha256')
  const files = new Set(manifest.toString().split('\n').map(line => line.slice(66)))
  for (const file of ['lexora-buddy-file-reader', 'lexora-buddy-process-control', 'lexora-buddy-terminal', 'search-tools/rg', 'search-tools/fd', 'target', 'version'])
    assert.ok(files.has(file), `Missing ${file} in ${name}`)
  return [target, { sha256, manifestSha256: digest(manifest), size: archive.length }]
}

async function main() {
  const response = await fetch(`https://api.github.com/repos/${releaseRepo}/releases/tags/${tag}`, { signal: AbortSignal.timeout(30_000) })
  assert.equal(response.status, 200)
  const release = await response.json()
  assert.equal(release.tag_name, tag)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, beta !== null)

  const entries = JSON.parse(await readFile(catalog, 'utf8'))
  const assets = Object.fromEntries(await Promise.all(workspaceRuntimeTargets.map(target => verify(release, target))))
  const recorded = entries.find(entry => entry.version === version)
  if (recorded) {
    assert.deepEqual(recorded.assets, assets, `Published assets changed for ${tag}`)
  }
  else {
    entries.push({ version, assets })
    entries.sort((a, b) => compareLexoraVersions(b.version, a.version))
    await writeFile(catalog, `${JSON.stringify(entries, null, 2)}\n`)
  }
  writeOutput(`Verified ${tag} workspace runtime archives and manifests: ${Object.keys(assets).join(', ')}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
