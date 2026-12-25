import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import process from 'node:process'

// Run from the staged service, without npm resolution or a development PATH.
const root = realpathSync(process.cwd())
const binary = `lexora-buddy-codemode${process.platform === 'win32' ? '.exe' : ''}`
const worker = realpathSync(join(root, 'resources', 'native-host', binary))
assert.ok(worker.startsWith(`${root}${sep}`), 'CodeMode executable outside packaged service')
const { packages } = JSON.parse(readFileSync(join(root, 'resources.json'), 'utf8'))
for (const { name } of packages)
  assert.ok(!name.startsWith('@earendil-works/pi-') && name !== 'quickjs-wasi', `Unexpected service package: ${name}`)

const request = [
  { type: 'start', code: 'return await tools.double({ value: 21 })', tools: [{ name: 'double', jsName: 'double', description: '' }] },
  { type: 'result', id: 1, ok: true, payload: '42' },
]
const lines = execFileSync(worker, [], {
  input: request.map(frame => `${JSON.stringify(frame)}\n`).join(''),
  encoding: 'utf8',
  timeout: 5000,
  windowsHide: true,
})
assert.deepEqual(lines.trim().split('\n').map(line => JSON.parse(line)), [
  { type: 'call', target: 'tool', id: 1, name: 'double', args: '{"value":21}' },
  { type: 'done', ok: true, value: '42', writes: '[]' },
])
