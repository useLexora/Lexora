import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertMobileSchema } from '../protocol-schema.mjs'

test('mobile schema export rejects unsupported nested validation keywords', () => {
  assert.throws(() => assertMobileSchema({ type: 'object', properties: { list: { type: 'array', uniqueItems: true } } }), /properties\/list\/uniqueItems/)
  assert.throws(() => assertMobileSchema({ type: 'string', format: 'email' }), /format/)
  assert.doesNotThrow(() => assertMobileSchema({ type: 'object', additionalProperties: { type: 'number', exclusiveMinimum: 0 }, propertyNames: { type: 'string', minLength: 1 } }))
})

test('mobile pairing assets keep direct QR formats and export relay-only QR and eight-digit PIN independently', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lexora-mobile-protocol-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  execFileSync(process.execPath, [fileURLToPath(new URL('../export-protocol.mjs', import.meta.url)), directory])
  const { pairing } = JSON.parse(readFileSync(join(directory, 'protocol-schema.json'), 'utf8'))
  const variants = pairing.pairingQrSchema.oneOf
  assert.deepEqual(variants.map(item => item.properties.version.const), [1, 2, 3])
  const [single, dual, relay] = variants
  assert.ok(single.required.includes('endpoint'))
  assert.ok(dual.required.includes('endpoint') && dual.required.includes('alternateEndpoint'))
  assert.ok(relay.required.includes('relayOrigin'))
  assert.ok(!relay.required.includes('endpoint') && !relay.required.includes('alternateEndpoint'))
  assert.ok(!('pin' in relay.properties))
  assert.equal(relay.additionalProperties, false)
  const origin = relay.properties.relayOrigin
  assert.equal(origin.type, 'string')
  assert.equal(origin.maxLength, 2048)
  assert.ok(!('const' in origin))
  const pattern = new RegExp(origin.pattern)
  for (const valid of ['https://cloud.uselexora.app', 'https://cloud.example.org:8443', 'http://127.0.0.1:3000'])
    assert.match(valid, pattern)
  for (const invalid of ['http://cloud.example.org', 'http://127.0.0.2', 'https://user@cloud.example.org', 'https://cloud.example.org/path', 'https://cloud.example.org?x', 'https://cloud.example.org#x'])
    assert.doesNotMatch(invalid, pattern)
  const pin = new RegExp(pairing.pairingPinSchema.properties.pin.pattern)
  assert.match('00123456', pin)
  assert.doesNotMatch('1234567', pin)
  assert.doesNotMatch('123456789', pin)
  assert.doesNotMatch('1234567a', pin)
})
