import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import runtime from '../platform/native/nodeRuntime.json' with { type: 'json' }
import targets from '../platform/targets.json' with { type: 'json' }

it('pins matching Node archives and licenses for every Buddy release target', () => {
  expect(runtime.release).toBe(`https://nodejs.org/dist/v${runtime.version}`)
  expect(runtime.sqliteVersion).toMatch(/^\d+\.\d+\.\d+$/)
  expect(Object.keys(runtime.targets).sort()).toEqual(Object.keys(targets).sort())
  for (const [id, { platform, architecture }] of Object.entries(targets)) {
    const windows = platform === 'win32'
    const root = `node-v${runtime.version}-${windows ? 'win' : platform}-${architecture}`
    expect(runtime.targets[id]).toEqual({
      archive: `${root}.${windows ? 'zip' : 'tar.gz'}`,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      entry: `${root}/${windows ? 'node.exe' : 'bin/node'}`,
      license: `${root}/LICENSE`,
      binary: windows ? 'node.exe' : 'node',
    })
  }
})

const check = fileURLToPath(new URL('../../../packaging/buddy/release/check-node-runtime.mjs', import.meta.url))

it.each([
  [process.versions.node, process.versions.sqlite, ''],
  ['0.0.0', process.versions.sqlite, 'Unexpected service Node.js version'],
  [process.versions.node, '0.0.0', 'Unexpected service SQLite version'],
])('probes Node %s and SQLite %s without leaving a service database behind', (node, sqlite, error) => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-runtime-test-'))
  try {
    const result = spawnSync(process.execPath, ['--no-global-search-paths', check, node, sqlite], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(error ? 1 : 0)
    if (error)
      expect(result.stderr).toContain(error)
    expect(readdirSync(directory)).toEqual([])
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
