import type { CdpAxNode } from '../browserCdpSchemas'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { browserObservationSchema, browserObserveParamsSchema, browserSnapshotOptionsSchema, getBrowserObservationTextByteLength } from '../../../../shared/browser'
import { cdpDomSnapshotSchema } from '../browserCdpSchemas'
import { collectDomFieldEntries, collectTrustedFrameIds, collectViewportNodeIds, containsVisibleSensitiveFieldMetadata, projectElements } from '../browserObservationProjection'
import { BrowserObservationStore } from '../BrowserObservationStore'

const header = {
  documentRevision: 0,
  observationId: '57f5a0a7-05b5-46ad-ab62-9bf276f91ddb',
  pageId: '2e3cabfc-0abe-4780-ae03-8cf1c69f27d1',
  sessionId: '3f82ab62-4a8b-46f6-a6b8-d9d647ba973c',
  status: 'ready' as const,
  title: 'Example',
  url: 'https://example.test/form',
}
const next = { ...header, observationId: '3ee6e4ba-d620-43c5-b33f-ca19089d8981' }
const origin = new URL(header.url).origin
const root = { id: 'main', securityOrigin: origin, url: header.url }
const viewport = { height: 200, width: 600, x: 20, y: 100 }

interface Field {
  id: number
  name: string
  attributes?: Record<string, string>
  checked?: string
  description?: string
  frameId?: string
  liveValue?: string
  parent?: number
  role?: string
  tag?: string
  value?: string
}

function capture(fields: Field[], options: Parameters<typeof projectElements>[6] = {}, current = header) {
  const strings: string[] = []
  const intern = (value: string) => strings.push(value) - 1
  const documents = Array.from(new Set(fields.map(field => field.frameId ?? 'main')), (frame) => {
    const rows = fields.filter(field => (field.frameId ?? 'main') === frame)
    return {
      frameId: intern(frame),
      nodes: {
        attributes: rows.map(row => Object.entries(row.attributes ?? {}).flatMap(([key, value]) => [intern(key), intern(value)])),
        backendNodeId: rows.map(row => row.id),
        nodeName: rows.map(row => intern(row.tag ?? 'INPUT')),
        inputValue: {
          index: rows.flatMap((row, index) => row.liveValue !== undefined ? [index] : []),
          value: rows.flatMap(row => row.liveValue !== undefined ? [intern(row.liveValue)] : []),
        },
      },
      layout: { bounds: rows.map((_, index) => [40, 130 + index * 40, 120, 32]), nodeIndex: rows.map((_, index) => index) },
    }
  })
  const nodes: CdpAxNode[] = fields.map(field => ({
    nodeId: `ax-${field.id}`,
    frameId: field.frameId ?? 'main',
    backendDOMNodeId: field.id,
    ignored: false,
    role: { value: field.role ?? 'textbox' },
    name: { value: field.name },
    description: { value: field.description },
    parentId: field.parent ? `ax-${field.parent}` : undefined,
    properties: field.checked ? [{ name: 'checked', value: { value: field.checked } }] : [],
    value: field.value !== undefined ? { value: field.value } : undefined,
  }))
  const domSnapshot = cdpDomSnapshotSchema.parse({ strings, documents })
  const entries = collectDomFieldEntries(domSnapshot)
  const metadata = new Map([...entries].map(([key, entry]) => [key, entry.attributes]))
  const visible = collectViewportNodeIds(domSnapshot, 'main', viewport)
  const result = projectElements(nodes, 'main', 400, current, visible, metadata, { domSnapshot, fieldEntries: entries, viewport, frameTree: { frameTree: { frame: root } }, ...options })
  const observation = browserObservationSchema.parse({
    ...current,
    elements: result.elements,
    diff: result.diff,
    truncated: !!result.truncationReason,
    ...(result.truncationReason && { truncation: { reasons: [result.truncationReason] } }),
  })
  return { ...result, entries, observation, visible }
}

describe('browser semantic observation', () => {
  it('maps native controls without treating ARIA lookalikes or private fields as editable', () => {
    const { observation } = capture([
      { id: 1, name: 'Units', role: 'spinbutton', attributes: { type: 'number' } },
      { id: 2, name: 'Total', role: 'spinbutton', attributes: { type: 'number', readonly: '' } },
      { id: 3, name: 'Scale', tag: 'DIV', role: 'spinbutton' },
      { id: 4, name: 'PIN', role: 'spinbutton', attributes: { type: 'number' } },
      { id: 5, name: 'Notice', tag: 'SUMMARY', role: 'DisclosureTriangle' },
      { id: 6, name: 'Native', tag: 'OPTION', role: 'option' },
      { id: 7, name: 'Custom', tag: 'LI', role: 'option', attributes: { role: 'option' } },
      { id: 8, name: 'Actions', tag: 'DIV', role: 'menuitem' },
      { id: 9, name: 'Payment', tag: 'SELECT', role: 'combobox', attributes: { name: 'payment' } },
      { id: 10, name: 'One-time code', role: 'spinbutton', attributes: { autocomplete: 'one-time-code', type: 'number' } },
    ])
    const find = (name: string) => observation.elements.find(item => item.name === name)
    expect(find('Units')?.actions).toEqual(['fill', 'type'])
    for (const name of ['Total', 'Scale', 'Native'])
      expect(find(name)?.actions).toEqual([])
    for (const name of ['Notice', 'Custom', 'Actions'])
      expect(find(name)?.actions).toEqual(['click'])
    for (const name of ['PIN', 'Payment'])
      expect(find(name)).toMatchObject({ inputMode: 'human', actions: [] })
    expect(find('One-time code')).toMatchObject({ inputMode: 'otp', actions: ['authenticate'] })
  })

  it('binds snapshot options to the correct mode and restricts sensitive actions in the wire schema', () => {
    const params = { pageId: header.pageId, sessionId: header.sessionId }
    expect(browserObserveParamsSchema.safeParse({ ...params, mode: 'screenshot', fullPage: true }).success).toBe(true)
    expect(browserObserveParamsSchema.safeParse({ ...params, compact: true, includeDiff: true }).success).toBe(true)
    for (const options of [{ fullPage: true }, { mode: 'screenshot', compact: true }, { mode: 'screenshot', includeDiff: true }, { mode: 'screenshot', fullPage: true, selector: 'body' }]) {
      expect(browserSnapshotOptionsSchema.safeParse(options).success).toBe(false)
      expect(browserObserveParamsSchema.safeParse({ ...params, ...options }).success).toBe(false)
    }
    const base = { frameId: 'main', name: 'Code', ref: 'e1', role: 'textbox', states: [] }
    const accepts = (element: object) => browserObservationSchema.safeParse({ ...header, elements: [{ ...base, ...element }], truncated: false }).success
    expect(accepts({ actions: ['authenticate'], valueState: 'empty', inputMode: 'otp' })).toBe(true)
    expect(accepts({ actions: ['authenticate'] })).toBe(false)
    expect(accepts({ actions: ['authenticate'], inputMode: 'otp', valueState: 'redacted' })).toBe(false)
    expect(accepts({ actions: ['fill'], inputMode: 'otp', valueState: 'empty' })).toBe(false)
    expect(accepts({ actions: ['upload', 'click'], role: 'button' })).toBe(false)
    expect(accepts({ actions: ['upload'], role: 'button', valueState: 'present', value: 'private' })).toBe(false)
  })

  it('limits the complete compact JSON, never rebinds a ref and surfaces a changed target and new status outside the last query', () => {
    const rows: Field[] = Array.from({ length: 380 }, (_, i) => ({ id: i + 1, name: `项目 ${i + 1}`, role: 'button' }))
    rows.push({ id: 400, name: 'Subscribe', role: 'checkbox', checked: 'false' })
    let now = 0
    const store = new BrowserObservationStore({ now: () => now, ttlMs: 100 })
    const nextRef = () => store.nextRef()
    try {
      const large = capture(rows)
      const targeted = capture(rows, { query: 'subscribe', nextRef })
      const ref = targeted.elements[0].ref
      expect(targeted.elements[0]).toMatchObject({ states: ['unchecked'], actions: ['click'], inViewport: false })
      store.store(header.observationId, { documentRevision: 0, frames: new Map(), complete: true, containsSensitiveInputs: false, targets: targeted.targets, semantic: targeted.semantic })
      store.clear(true)
      expect(store.get(header.observationId)).toBeUndefined()
      rows[380].checked = 'true'
      rows.push({ id: 401, name: 'Subscription confirmed', role: 'status' })
      const fresh = capture(rows, { compact: true, includeDiff: true, actionTargetRef: ref, previous: store.latestSemantic(), nextRef }, { ...next, documentRevision: 1 })
      expect(fresh.elements[0]).toMatchObject({ name: 'Subscribe', states: ['checked'] })
      expect(fresh.elements[1].name).toBe('Subscription confirmed')
      expect(fresh.diff).toEqual({ baseObservationId: header.observationId, added: [fresh.elements[1].ref], changed: [fresh.elements[0].ref], removed: 0, partial: true })
      expect(fresh.targets.has(ref)).toBe(false)
      expect(fresh.targets.get(fresh.elements[0].ref)?.backendDOMNodeId).toBe(400)
      expect(fresh.observation.truncated).toBe(true)
      expect(fresh.observation.truncation?.reasons).toContain('element-limit')
      expect(getBrowserObservationTextByteLength(large.observation)).toBeGreaterThan(28 * 1_024)
      expect(getBrowserObservationTextByteLength(fresh.observation)).toBeLessThanOrEqual(6 * 1_024)
      expect(fresh.elements.length).toBeLessThanOrEqual(24)
      now = 100
      expect(store.latestSemantic()).toBeUndefined()
    }
    finally { store.dispose() }
  })

  it('compares semantic state without ref, layout or order noise and never returns a removed value or ref', () => {
    const original = capture([{ id: 1, name: 'Save', role: 'button' }, { id: 2, name: 'Email', value: 'previous fixture value' }], { compact: false })
    expect(original.elements[0]).toMatchObject({ rect: { x: 20, y: 30, width: 120, height: 32 }, inViewport: true })
    const fresh = capture([{ id: 32, name: 'Email', value: 'new fixture value' }, { id: 34, name: 'Save', role: 'button' }], { previous: original.semantic, includeDiff: true }, next)
    expect(fresh.elements.map(element => element.ref)).not.toContain('e1')
    expect(fresh.diff).toMatchObject({ added: [], removed: 0, changed: [fresh.elements.find(element => element.name === 'Email')!.ref] })
    expect(JSON.stringify(fresh.observation)).not.toContain('previous fixture value')
    const removed = capture([{ id: 1, name: 'Save', role: 'button' }], { previous: original.semantic, includeDiff: true }, next)
    expect(removed.diff).toEqual({ baseObservationId: header.observationId, added: [], changed: [], removed: 1 })
    expect(browserObservationSchema.safeParse({ ...removed.observation, diff: { ...removed.diff, added: ['e2'] } }).success).toBe(false)
    const store = new BrowserObservationStore({ now: Date.now, ttlMs: 1_000 })
    store.store(header.observationId, { documentRevision: 0, frames: new Map(), complete: true, containsSensitiveInputs: false, targets: original.targets, semantic: original.semantic })
    store.clear()
    expect(store.latestSemantic()).toBeUndefined()
    store.dispose()
  })

  it('matches duplicate labels by semantic state across remounts, never by the order of refs', () => {
    const rows = [
      { id: 1, role: 'checkbox', name: 'Choice', checked: 'true' },
      { id: 2, role: 'checkbox', name: 'Choice', checked: 'false' },
    ]
    const original = capture(rows)
    const replaced = capture(rows.map(row => ({ ...row, id: row.id + 100 })), { previous: original.semantic, includeDiff: true }, next)
    expect(replaced.diff).toEqual({ baseObservationId: header.observationId, added: [], changed: [], removed: 0 })
    expect([...replaced.targets.keys()]).toEqual(['e3', 'e4'])
  })

  it('retains the requested target when the page exceeds the bounded comparison index', () => {
    const fields = Array.from({ length: 240 }, (_, i) => ({ id: i + 1, name: `字段${i} ${'界'.repeat(800)}`, role: 'button' }))
    fields.push({ id: 900, name: 'Target', role: 'button' })
    const original = capture(fields, { query: 'target' })
    expect(original.semantic?.partial).toBe(true)
    const fresh = capture(fields, { compact: true, includeDiff: true, actionTargetRef: original.elements[0].ref, previous: original.semantic }, next)
    expect(fresh.elements[0].name).toBe('Target')
    expect(fresh.diff?.partial).toBe(true)
  })

  it('accounts for multi-byte, escaped and individually clipped strings, including the diff and truncation metadata', () => {
    const rows = Array.from({ length: 80 }, (_, id) => ({ id: id + 1, name: `长文本 ${id} ${'界'.repeat(800)}`, value: '\u0001'.repeat(500) }))
    const initial = capture(rows.slice(0, 2))
    const compact = capture(rows, { compact: true, includeDiff: true, previous: initial.semantic }, next)
    expect(compact.elements[0].name.endsWith('…')).toBe(true)
    expect(compact.observation.truncation?.reasons).toContain('text-limit')
    expect(Buffer.byteLength(JSON.stringify(compact.observation))).toBeLessThanOrEqual(6 * 1_024)
    expect(compact.diff?.partial).toBe(true)
    expect(compact.targets.get(compact.elements[0].ref)?.name.length).toBeGreaterThan(160)
  })

  it('only promotes native, empty, unambiguous login, code and file controls; redacts dynamic values and AX descendants', () => {
    const rows: Field[] = [
      { id: 1, name: 'Account entry', attributes: { type: 'password' } },
      { id: 2, name: 'Code', attributes: { autocomplete: 'one-time-code', type: 'tel' } },
      { id: 3, name: 'Confirm password', attributes: { type: 'password' } },
      { id: 4, name: 'New', attributes: { type: 'password', autocomplete: 'new-password' } },
      { id: 5, name: 'API Token', attributes: { type: 'password' } },
      { id: 6, name: 'Payment', attributes: { type: 'password', autocomplete: 'cc-csc' } },
      { id: 7, name: 'Disabled', attributes: { type: 'password', disabled: '' } },
      { id: 8, name: 'Choose secret-file.txt', attributes: { 'type': 'file', 'aria-label': 'Attach' }, role: 'button', description: 'secret-file.txt', liveValue: 'C:\\fakepath\\secret-file.txt' },
      { id: 9, name: 'secret-file.txt', role: 'StaticText', parent: 8 },
      { id: 10, name: 'API key', attributes: { id: 'apiKey' }, description: 'fixture-live-token', liveValue: 'fixture-live-token' },
      { id: 11, name: 'Impersonator', role: 'button', tag: 'DIV', attributes: { type: 'file' } },
    ]
    const result = capture(rows)
    const find = (name: string) => result.elements.find(element => element.name === name)
    expect(find('Account entry')).toMatchObject({ actions: ['fillPassword'], inputMode: 'password', valueState: 'empty' })
    expect(find('Code')).toMatchObject({ actions: ['authenticate'], inputMode: 'otp', valueState: 'empty' })
    for (const name of ['Confirm password', 'New', 'API Token', 'Payment', 'Disabled', 'Impersonator'])
      expect(find(name)).toMatchObject({ actions: [], inputMode: 'human' })
    expect(find('API key')).toMatchObject({ actions: [], inputMode: 'human', valueState: 'redacted' })
    expect(find('Attach')).toMatchObject({ role: 'button', actions: ['upload'] })
    expect(find('Attach')).not.toHaveProperty('value')
    expect(JSON.stringify([result.observation, [...result.targets], [...result.semantic!.entries]])).not.toMatch(/secret-file|fakepath|fixture-live-token/)
    expect(containsVisibleSensitiveFieldMetadata(result.entries, result.visible)).toBe(false)
    expect(containsVisibleSensitiveFieldMetadata(result.entries, new Set())).toBe(true)
    const filled = capture([{ ...rows[1], liveValue: 'fixture-code' }])
    expect(filled.elements[0]).toMatchObject({ inputMode: 'human', actions: [], valueState: 'redacted' })
    expect(filled.containsVisibleSensitiveValues).toBe(true)
    const split = capture([rows[1], { ...rows[1], id: 22 }])
    expect(split.elements.every(element => element.inputMode === 'human')).toBe(true)
    const digit = capture([{ id: 1, name: 'Digit', attributes: { autocomplete: 'one-time-code', maxlength: '1' } }])
    expect(digit.elements[0].inputMode).toBe('human')
  })

  it('requires verifiable security origins and an unbroken same-origin chain for nested private inputs', () => {
    const child = (id: string, parentId: string, securityOrigin = origin) => ({ id, parentId, securityOrigin, url: `${origin}/login` })
    const frameTree = { frameTree: { frame: root, childFrames: [
      { frame: child('direct', 'main'), childFrames: [{ frame: child('nested', 'direct') }] },
      { frame: child('opaque', 'main', '://') },
      { frame: child('other', 'main', 'https://other.test'), childFrames: [{ frame: child('untrusted', 'other') }] },
      { frame: { id: 'unknown', parentId: 'main', url: header.url } },
    ] } }
    expect([...collectTrustedFrameIds(frameTree, 'main', header.url)]).toEqual(['main', 'direct', 'nested'])
    const result = capture(['direct', 'nested', 'other', 'unknown', 'untrusted', 'opaque'].map((frameId, i) => ({ id: i + 1, name: frameId, frameId, attributes: { type: 'password' } })), { frameTree })
    for (const element of result.elements)
      expect(element.inputMode).toBe(['direct', 'nested'].includes(element.frameId) ? 'password' : 'human')
    expect(capture([{ id: 1, name: 'Login', attributes: { type: 'password' } }], { frameTree: undefined }).elements[0].inputMode).toBe('human')
  })
})
