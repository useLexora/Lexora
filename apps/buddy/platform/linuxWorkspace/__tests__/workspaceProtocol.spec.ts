import { describe, expect, it } from 'vitest'
import { verifyRuntimeProbe } from '../workspaceRuntime'

const identity = { uid: 1000, target: 'linux-x64' } as const
const ready = '{"version":2,"event":"ready"}'
const shutdown = '{"result":null, "id":1}'

function probe(hello = ready, reply = shutdown) {
  return `linux-x64 1000\n${hello}\n${reply}\n\0`
}

describe('workspace runtime activation', () => {
  it.each([
    [ready, []],
    ['{"event":"ready","repository":true,"search":true,"version":2}', ['search']],
    ['{"extensions":["future","search","programs"],"version":2,"event":"ready","extra":true}', ['search', 'programs']],
    ['{"extensions":["programs"],"search":true,"version":2,"event":"ready"}', ['programs']],
    ['{"programs":true,"version":2,"event":"ready"}', []],
    ['{"extensions":["resourceFiles"],"version":2,"event":"ready"}', ['resourceFiles']],
    ['{"extensions":["directoryVersions","future","resourceFiles"],"version":2,"event":"ready"}', ['resourceFiles', 'directoryVersions']],
    ['{"directoryVersions":true,"version":2,"event":"ready"}', []],
    ['{"extensions":["repository"],"search":true,"version":2,"event":"ready"}', []],
  ] as const)('prefers extensions over legacy fields and keeps only supported features: %s', (hello, expected) => {
    expect(verifyRuntimeProbe(probe(hello), identity)).toEqual(new Set(expected))
  })

  it.each([
    probe('{"event":"ready","version":1}'),
    probe('{"event":"ready","version":2,"extensions":"search"}'),
    probe(ready, '{"id":2,"result":null}'),
    probe(ready, '{"id":1,"result":null,"error":"failed"}'),
    probe(ready, 'invalid'),
    probe(shutdown, ready),
    probe().slice(0, -1),
    `${probe()}extra`,
    probe(`${ready}\n${ready}`),
  ])('refuses malformed or incomplete probes: %j', (output) => {
    expect(() => verifyRuntimeProbe(output, identity)).toThrow('WORKSPACE_PROTOCOL_INVALID')
  })

  it('does not let a valid handshake override the target or user', () => {
    expect(() => verifyRuntimeProbe(probe(), { ...identity, uid: 1001 })).toThrow('WSL_RUNTIME_IDENTITY_INVALID')
    expect(() => verifyRuntimeProbe(probe(), { ...identity, target: 'linux-arm64' })).toThrow('WSL_RUNTIME_IDENTITY_INVALID')
  })
})
