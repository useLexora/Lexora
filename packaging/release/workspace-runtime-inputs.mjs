import { execFileSync, spawnSync } from 'node:child_process'

const inputs = [
  'LICENSE',
  '.cargo',
  'rust-toolchain*',
  'apps/buddy/.cargo',
  'apps/buddy/native/.cargo',
  'apps/buddy/native/Cargo.toml',
  'apps/buddy/native/Cargo.lock',
  'apps/buddy/native/host',
  'apps/buddy/native/terminal',
  ':(exclude,glob)apps/buddy/native/**/__tests__/**',
  'apps/buddy/platform/native/nativeHost.json',
  'apps/buddy/platform/native/searchTools.json',
  'apps/buddy/platform/targets.json',
  'packaging/buddy/release/native-host.mjs',
  'packaging/buddy/release/package-workspace-runtime.mjs',
  'packaging/buddy/release/search-tools.mjs',
  'packaging/buddy/release/targets.mjs',
]

export function workspaceRuntimeInputsChanged(cwd, version, commit) {
  const tag = `refs/tags/v${version}`
  const revisions = [`${tag}^{commit}`, ...(commit ? [commit] : [])]
  const { status } = spawnSync('git', ['diff', '--quiet', '--no-ext-diff', ...revisions, '--', ...inputs], { cwd })
  if (status !== 0 && status !== 1)
    throw new Error(`Cannot compare workspace runtime inputs with ${tag}; fetch the tag or use --new-workspace-runtime`)
  if (status === 1 || commit)
    return status === 1
  return execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', ...inputs], { cwd }).length > 0
}
