import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import process from 'node:process'

// Run in the shipped Node runtime. Verify that both native classes share
// the same journal and that the runtime can deliver an asynchronous result.
async function main() {
  const { NativeJournal, NativeEngine } = createRequire(import.meta.url)(process.argv[2])
  const journal = new NativeJournal(JSON.stringify({ mode: 'memory', cwd: process.cwd() }))
  const engine = new NativeEngine()
  const message = { role: 'user', content: 'test', timestamp: 1 }
  journal.call('append', JSON.stringify({ type: 'message', message }))
  assert.equal(engine.seed('check', journal, Buffer.byteLength(JSON.stringify([message]))), 1)
  engine.release('check')
  const frame = await new Promise((resolve) => {
    engine.start('project', journal.call('entries'), resolve)
  })
  assert.deepEqual(JSON.parse(frame).value.messages, [message])
}

process.exitCode = 1
main().then(() => {
  process.exitCode = 0
}).catch(error => console.error(error))
