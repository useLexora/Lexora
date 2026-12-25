import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { writeOutput } from '../../shared/cli-output.mjs'
import { resolveBuddyOutputPaths } from './output-paths.mjs'
import { resolveBuildTarget } from './targets.mjs'

const repoRoot = resolve(import.meta.dirname, '../../..')
// Each agent crate owns its lockfile and test suite outside the native workspace.
const nativeManifests = ['Cargo.toml', 'agent-core/Cargo.toml', 'pi-ai/Cargo.toml', 'pi-coding-agent/Cargo.toml', 'pi-desktop/Cargo.toml', 'pi-session/Cargo.toml']
const qualitySteps = [
  ['Lint workspace', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'lint']],
  ['Type-check workspace', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'type-check']],
  ...nativeManifests.flatMap((name) => {
    const manifest = ['--manifest-path', `apps/buddy/native/${name}`]
    const options = ['--locked', ...manifest, '--target-dir', 'apps/buddy/.output/build/native', '--workspace']
    return [
      [`Native format (${name})`, 'cargo', ['fmt', ...manifest, '--all', '--', '--check']],
      [`Native clippy (${name})`, 'cargo', ['clippy', ...options, '--all-targets', '--', '-D', 'warnings']],
      [`Native tests (${name})`, 'cargo', ['test', ...options]],
    ]
  }),
]
const packageSteps = {
  dmg: ['macOS DMG package', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'package:macos']],
  deb: ['Ubuntu deb package', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'package:deb']],
  rpm: ['Fedora RPM package', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'package:rpm']],
  pacman: ['Arch Linux package', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'package:arch']],
  nsis: ['Windows NSIS and ZIP packages', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'package:windows']],
}

export function createBuddyReleasePreflightSteps(stage = 'all', targetId = `${process.platform}-${process.arch}`) {
  const platform = resolveBuildTarget(targetId)
  const target = stage === 'all' ? platform.packageFormats[0] : stage === 'windows' ? 'nsis' : stage
  const steps = stage === 'all'
    ? [...qualitySteps, packageSteps[target], ['Test workspace', 'pnpm', ['--filter', '@uselexora/lexora-buddy', 'test']]]
    : platform.packageFormats.includes(target) && packageSteps[target]
      ? [packageSteps[target]]
      : undefined

  if (!steps)
    throw new Error(`Unknown Buddy preflight stage: ${stage}`)

  return steps.map(([label, command, args]) => ({ label, command, args }))
}

export function createBuddyReleaseEnvironment(
  env,
  defaultSourceDateEpoch,
  cargoTargetDirectory = resolveBuddyOutputPaths(repoRoot).build.native,
) {
  const sourceDateEpoch = String(defaultSourceDateEpoch)
  if (!/^\d+$/.test(sourceDateEpoch))
    throw new Error('Buddy release SOURCE_DATE_EPOCH must be a Unix timestamp')
  if (env.SOURCE_DATE_EPOCH !== undefined && String(env.SOURCE_DATE_EPOCH) !== sourceDateEpoch)
    throw new Error('Buddy release SOURCE_DATE_EPOCH must match Buddy metadata')

  return {
    ...env,
    CARGO_TARGET_DIR: cargoTargetDirectory,
    RUSTFLAGS: env.RUSTFLAGS ?? '-D warnings',
    RUST_MIN_STACK: env.RUST_MIN_STACK ?? '16777216',
    SOURCE_DATE_EPOCH: sourceDateEpoch,
  }
}

const buildCommands = {
  darwin: { node: { command: process.execPath } },
  linux: { node: { command: process.execPath } },
  win32: { node: { command: process.execPath }, pnpm: { command: 'pnpm.cmd', shell: true } },
}

export function runBuddyReleasePreflight(options = {}) {
  const cwd = options.cwd ?? repoRoot
  const env = options.env ?? process.env
  const stage = options.stage ?? 'all'
  const productMetadata = JSON.parse(readFileSync(
    join(cwd, 'apps/buddy/buddy.version.json'),
    'utf8',
  ))
  const releaseEnvironment = createBuddyReleaseEnvironment(
    env,
    String(productMetadata.sourceDateEpoch ?? ''),
    resolveBuddyOutputPaths(cwd).build.native,
  )

  for (const step of createBuddyReleasePreflightSteps(stage)) {
    writeOutput(`\n[Buddy] ${step.label}`)
    const invocation = buildCommands[process.platform][step.command] ?? { command: step.command }
    execFileSync(invocation.command, step.args, {
      cwd,
      env: releaseEnvironment,
      stdio: 'inherit',
      shell: invocation.shell ?? false,
    })
  }

  writeOutput(`\nLexora Buddy ${stage} gate passed`)
}

function readStage(args) {
  if (args.length === 0)
    return 'all'
  if (args.length === 2 && args[0] === '--stage')
    return args[1]
  throw new Error('Usage: preflight.mjs [--stage deb|pacman|nsis|dmg]')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runBuddyReleasePreflight({ stage: readStage(process.argv.slice(2)) })
