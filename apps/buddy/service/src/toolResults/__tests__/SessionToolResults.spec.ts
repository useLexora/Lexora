import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_TOOL_RESULT_BYTES, SessionToolResults } from '../SessionToolResults'

const unavailable = 'TOOL_RESULT_UNAVAILABLE_OR_EXPIRED'

function fixture() {
  const lifetime = new AbortController()
  const owner = { runId: 'run', branchId: 'main', actorId: 'actor' as string | null, signal: new AbortController().signal }
  const results = new SessionToolResults({ signal: lifetime.signal, getOwner: () => owner })
  return { lifetime, owner, results }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('sessionToolResults', () => {
  it('limits references to this session, branch and actor and rejects stale writers', () => {
    const { results, owner, lifetime } = fixture()
    const writer = results.writer()!
    const { resultId } = writer.saveText('private')!
    expect(resultId).not.toEqual(results.saveText('private')!.resultId)
    expect(() => fixture().results.describe(resultId)).toThrow(unavailable)
    expect(() => results.describe('/etc/passwd')).toThrow(unavailable)
    owner.runId = 'next'
    expect(writer.saveText('late')).toBeNull()
    expect(results.readText(resultId).text).toBe('private')
    owner.actorId = 'peer'
    expect(() => results.bytes(resultId)).toThrow(unavailable)
    owner.actorId = 'actor'
    owner.branchId = 'fork'
    expect(() => results.readText(resultId)).toThrow(unavailable)
    owner.branchId = ''
    expect(results.writer()).toBeNull()
    owner.branchId = 'main'
    owner.signal = AbortSignal.abort()
    expect(() => results.describe(resultId)).toThrow(unavailable)
    expect(results.saveText('cancelled')).toBeNull()
    owner.signal = new AbortController().signal
    lifetime.abort()
    expect(results.writer()).toBeNull()
    expect(() => results.describe(resultId)).toThrow(unavailable)
  })

  it('binds anonymous actors to one run and makes revocation irreversible', () => {
    const { results, owner } = fixture()
    owner.actorId = null
    let enabled = true
    const writer = results.writer(() => enabled)!
    const ref = writer.saveText('value')!
    owner.runId = 'other'
    expect(() => results.describe(ref.resultId)).toThrow(unavailable)
    owner.runId = 'run'
    enabled = false
    expect(writer.saveText('late')).toBeNull()
    expect(() => results.describe(ref.resultId)).toThrow(unavailable)
    enabled = true
    expect(() => results.describe(ref.resultId)).toThrow(unavailable)
    const another = writer.saveText('value')!
    const derived = results.saveText('derived', another.resultId)!
    expect(results.readText(derived.resultId).text).toBe('derived')
    results.revoke(another.resultId)
    expect(() => results.bytes(another.resultId)).toThrow(unavailable)
    expect(() => results.bytes(derived.resultId)).toThrow(unavailable)
  })

  it('does not return a derived handle when its own insertion evicts the source', () => {
    const { results } = fixture()
    const source = results.saveText('original')!
    for (let i = 0; i < 255; i++)
      results.saveText('small')
    expect(results.saveText('observation', source.resultId)).toBeNull()
    expect(results.has(source.resultId)).toBe(false)
  })

  it('enforces a hard lifetime and evicts oldest references by count and byte budget', () => {
    vi.useFakeTimers()
    const { results } = fixture()
    const oldest = results.saveText('oldest')!
    for (let i = 0; i < 256; i++)
      results.saveText('small')
    expect(() => results.describe(oldest.resultId)).toThrow(unavailable)
    const small = results.saveText('small')!
    expect(results.saveText('x'.repeat(MAX_TOOL_RESULT_BYTES + 1))).toBeNull()
    const full = results.saveText('a'.repeat(MAX_TOOL_RESULT_BYTES))!
    expect(() => results.describe(small.resultId)).toThrow(unavailable)
    vi.advanceTimersByTime(29 * 60 * 1000)
    expect(results.describe(full.resultId)).toEqual(full)
    vi.advanceTimersByTime(60 * 1000)
    expect(() => results.describe(full.resultId)).toThrow(unavailable)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns exact UTF-16 pages, preserving escaped content and rejecting split code points', () => {
    const { results } = fixture()
    const body = `a😀${'\u0000'.repeat(15000)}末尾`
    const { resultId } = results.saveText(body)!
    expect(() => results.readText(resultId, 2)).toThrow('TEXT_READ_OFFSET_INSIDE_SURROGATE_PAIR')
    expect(() => results.readText(resultId, 1, 1)).toThrow('TEXT_READ_LIMIT_TOO_SMALL_FOR_CHARACTER')
    expect(() => results.readText(resultId, body.length + 1)).toThrow('TEXT_READ_OFFSET_OUT_OF_RANGE')
    expect(() => results.readText(resultId, 0, 16001)).toThrow('TEXT_READ_INVALID_LIMIT')
    let combined = ''
    for (;;) {
      const page = results.readText(resultId, combined.length)
      expect(Buffer.byteLength(JSON.stringify(page.text))).toBeLessThanOrEqual(32 * 1024)
      combined += page.text
      expect(page.nextOffset).toBe(page.complete ? null : combined.length)
      if (page.complete)
        break
    }
    expect(combined).toBe(body)
  })

  it.each([
    [' Text/Plain ; CHARSET = "uTf8" ', 'text/plain'],
    ['Application/Problem+JSON; profile="a; charset=latin1"; charset=UTF-8', 'application/problem+json'],
    ['application/json; version=1', 'application/json'],
  ])('normalizes %s and round-trips the exact UTF-8 slice', (mimeType, normalized) => {
    const { results } = fixture()
    const raw = Buffer.from('\uFEFF{"value":"中文😀"}\r\n')
    const slice = Buffer.concat([Buffer.from([255]), raw, Buffer.from([0])]).subarray(1, -1)
    const reference = results.writer()!.saveBytes(slice, mimeType)!
    slice.fill(0)
    expect(reference).toMatchObject({ kind: 'text', mimeType: normalized, sizeBytes: raw.length, length: raw.toString().length })
    expect(results.readText(reference.resultId).text).toBe(raw.toString())
    expect(results.bytes(reference.resultId)).toEqual(raw)
  })

  it.each([
    ['text/plain; charset=ISO-8859-1', Buffer.from('café')],
    ['application/json; CHARSET = "utf-16le"', Buffer.from('{}')],
    ['text/plain; charset=utf-8; charset=gbk', Buffer.from('hello')],
    ['text/plain; charset=utf-8', Buffer.from([0xC3, 0x28])],
    ['text/plain; charset=UTF-8', Buffer.from([0, 1, 2])],
    ['application/octet-stream; charset=utf-8', Buffer.from('ASCII')],
    ['text/plain; charset=utf-8\r\nInjected: value', Buffer.from('hello')],
  ] as const)('keeps unsupported or invalid content copy-only (%s)', (mimeType, raw) => {
    const { results } = fixture()
    const reference = results.writer()!.saveBytes(raw, mimeType)!
    expect(reference.kind).toBe('binary')
    expect(() => results.readText(reference.resultId)).toThrow('TOOL_RESULT_NOT_TEXT')
    expect(results.bytes(reference.resultId)).toEqual(raw)
  })

  it('prefers image signatures to a misleading text charset', () => {
    const { results } = fixture()
    const gif = Buffer.from('GIF89a')
    const reference = results.writer()!.saveBytes(gif, 'text/plain; charset=utf-8')!
    expect(reference).toMatchObject({ kind: 'image', mimeType: 'image/gif' })
    expect(() => results.readText(reference.resultId)).toThrow('TOOL_RESULT_NOT_TEXT')
    expect(results.bytes(reference.resultId)).toEqual(gif)
  })

  it('snapshots immutable raw bytes and distinguishes valid UTF-8 from a misleading MIME type', () => {
    const { results } = fixture()
    const bytes = Buffer.from([0, 255, 1])
    const binary = results.writer()!.saveBytes(bytes, 'text/plain')!
    expect(binary.kind).toBe('binary')
    bytes.fill(0)
    results.bytes(binary.resultId).fill(0)
    expect(results.bytes(binary.resultId)).toEqual(Buffer.from([0, 255, 1]))
    const svg = Buffer.from('\uFEFF<svg/>')
    const text = results.writer()!.saveBytes(svg, 'image/svg+xml')!
    expect(results.readText(text.resultId).text).toBe(svg.toString())
    expect(results.bytes(text.resultId)).toEqual(svg)
  })
})
