import type { BrowserObservation, BrowserObservedElement } from '../../../shared/browser'
import type { BrowserObservationHeader, ProjectedElement, ProjectedNode } from './browserObservationProjection'
import { Buffer } from 'node:buffer'
import { BROWSER_MAX_OBSERVATION_TEXT_BYTES, getBrowserObservationTextByteLength } from '../../../shared/browser'

interface SemanticEntry {
  identity: string
  state: string
  ref?: string
}

export interface BrowserSemanticSnapshot {
  documentRevision: number
  observationId: string
  pageId: string
  sessionId: string
  entries: Map<string, SemanticEntry>
  targets: Map<string, string>
  partial: boolean
}

export interface SemanticSnapshotOptions {
  actionTargetRef?: string
  compact?: boolean
  includeDiff?: boolean
  previous?: BrowserSemanticSnapshot
  nextRef?: () => string
}

const MAX_BASELINE_BYTES = 256 * 1_024
const MAX_BASELINE_ENTRIES = 2_048
const COMPACT_BYTES = 6 * 1_024
const COMPACT_ELEMENTS = 24
const TRUNCATION_RESERVE = 160

function nodeKey(node: ProjectedNode) {
  return `${node.element.frameId}\0${node.backendDOMNodeId}`
}

function describe(node: ProjectedNode): SemanticEntry {
  const { frameId, role, name, description, actions, inputMode, level, states, value, valueState } = node.element
  return {
    identity: JSON.stringify([frameId, role, name]),
    state: JSON.stringify([description, actions, inputMode, level, states, value, valueState]),
  }
}

function compareSemantics(
  nodes: ProjectedNode[],
  header: BrowserObservationHeader,
  previous: BrowserSemanticSnapshot | undefined,
) {
  const { observationId, pageId, sessionId, documentRevision } = header
  const semantic: BrowserSemanticSnapshot = { observationId, pageId, sessionId, documentRevision, entries: new Map(), targets: new Map(), partial: false }
  const unmatched = new Map(previous?.entries)
  const changes = new Map<string, 'added' | 'changed'>()
  let bytes = 0
  for (const node of nodes) {
    const key = nodeKey(node)
    const before = unmatched.get(key)
    unmatched.delete(key)
    if (semantic.partial && !before)
      continue
    const current = describe(node)
    if (before) {
      if (before.identity !== current.identity || before.state !== current.state)
        changes.set(key, 'changed')
      else if (previous?.documentRevision === documentRevision)
        current.ref = before.ref
    }
    bytes += Buffer.byteLength(current.identity) + Buffer.byteLength(current.state) + Buffer.byteLength(key)
    if (bytes > MAX_BASELINE_BYTES || semantic.entries.size >= MAX_BASELINE_ENTRIES) {
      semantic.partial = true
      continue
    }
    semantic.entries.set(key, current)
  }

  let removed = unmatched.size
  if (previous) {
    const replaced = new Map<string, { count: number, states: Map<string, number> }>()
    for (const entry of unmatched.values()) {
      const group = replaced.get(entry.identity) ?? { count: 0, states: new Map<string, number>() }
      group.count++
      group.states.set(entry.state, (group.states.get(entry.state) ?? 0) + 1)
      replaced.set(entry.identity, group)
    }
    const pending: [string, string][] = []
    for (const [key, current] of semantic.entries) {
      if (previous.entries.has(key))
        continue
      const group = replaced.get(current.identity)
      const matches = group?.states.get(current.state)
      if (group && matches) {
        group.states.set(current.state, matches - 1)
        group.count--
        removed--
      }
      else {
        pending.push([key, current.identity])
      }
    }
    for (const [key, identity] of pending) {
      const group = replaced.get(identity)
      if (group?.count) {
        group.count--
        removed--
        changes.set(key, 'changed')
      }
      else {
        changes.set(key, 'added')
      }
    }
  }
  return { semantic, changes, removed }
}

function compactElement(element: ProjectedElement): ProjectedElement {
  const clip = (text: string) => text.length <= 160 ? text : `${text.slice(0, 159)}…`
  if (element.name.length <= 160 && (element.description?.length ?? 0) <= 160 && (element.value?.length ?? 0) <= 160)
    return element
  return {
    ...element,
    name: clip(element.name),
    ...(element.description && { description: clip(element.description) }),
    ...(element.value && { value: clip(element.value) }),
  }
}

export function selectSemanticSnapshot(
  nodes: ProjectedNode[],
  ranked: { node: ProjectedNode, index: number, priority: number }[],
  header: BrowserObservationHeader,
  maxElements: number,
  options: SemanticSnapshotOptions,
) {
  const previous = options.previous?.pageId === header.pageId && options.previous.sessionId === header.sessionId ? options.previous : undefined
  const { semantic, changes, removed } = compareSemantics(nodes, header, previous)
  const diff: BrowserObservation['diff'] = options.includeDiff && previous
    ? { baseObservationId: previous.observationId, added: [], changed: [], removed }
    : undefined
  const compact = options.compact
  let lastRef = 0
  if (!options.nextRef && previous) {
    for (const ref of previous.targets.keys())
      lastRef = Math.max(lastRef, Number(ref.slice(1)))
  }
  if (compact || diff) {
    for (const item of ranked) {
      const key = nodeKey(item.node)
      const changed = changes.has(key)
      const target = options.actionTargetRef && previous?.targets.get(options.actionTargetRef) === key
      const status = item.priority === 3 || item.node.element.role === 'dialog'
      const inView = item.node.inViewport
      item.priority += (target ? 100 : 0) + (item.node.focused ? 60 : 0) + (changed ? 30 : 0)
        + (status ? 20 : 0) + (inView ? 10 : 0) + (item.node.element.role === 'heading' ? 3 : 0)
    }
  }
  ranked.sort((a, b) => b.priority - a.priority || a.index - b.index)
  const elements: BrowserObservedElement[] = []
  const selected = new Map<string, ProjectedNode>()
  const limit = compact ? Math.min(maxElements, COMPACT_ELEMENTS) : maxElements
  let bytes = getBrowserObservationTextByteLength({ ...header, elements, diff, truncated: false }) + TRUNCATION_RESERVE
  const budget = compact ? Math.min(BROWSER_MAX_OBSERVATION_TEXT_BYTES, Math.max(COMPACT_BYTES, bytes + 1_024)) : BROWSER_MAX_OBSERVATION_TEXT_BYTES
  let truncationReason: 'text-limit' | 'element-limit' | null = null
  for (const { node } of ranked) {
    if (elements.length === limit) {
      truncationReason ??= 'element-limit'
      break
    }
    const key = nodeKey(node)
    const entry = semantic.entries.get(key)
    const ref = entry?.ref ?? options.nextRef?.() ?? `e${++lastRef}`
    const data = compact ? compactElement(node.element) : node.element
    const element = { ...data, ref }
    const change = diff && changes.get(key)
    const cost = getBrowserObservationTextByteLength(element) + 1 + (change ? ref.length + 3 : 0)
    if (bytes + cost > budget) {
      truncationReason = 'text-limit'
      if (elements.length)
        break
      continue
    }
    if (node.textTruncated || data !== node.element)
      truncationReason = 'text-limit'
    bytes += cost
    if (entry)
      entry.ref = ref
    if (diff && change)
      diff[change].push(ref)
    semantic.targets.set(ref, key)
    selected.set(ref, node)
    elements.push(element)
  }
  if (diff && (semantic.partial || previous?.partial || truncationReason || elements.length < nodes.length))
    diff.partial = true
  return { diff, elements, selected, semantic, truncationReason }
}
