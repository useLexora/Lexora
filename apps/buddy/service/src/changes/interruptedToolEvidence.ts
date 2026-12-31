import type { DatabaseSync } from 'node:sqlite'
import type { SandboxRejectionCode } from '../../../shared/permissions/shellSandbox'
import { sandboxRejectionCodeSchema } from '../../../shared/permissions/shellSandbox'
import { OPERATING_SYSTEM } from '../../../shared/platform/identifiers'
import { isPiShellToolName, isShellToolName } from '../agent/extensions/piBuiltinTools'
import { assertCommittedRead } from '../storage/transaction'
import { parseSandboxDispatch, SANDBOX_REJECTION_REASON, UNSTARTED_LINUX_DISPATCH } from './mutationRepository'

export interface InterruptedToolCallEvidence {
  toolCallId: string
  toolName: string
  paths: readonly string[]
  execution: 'unknown' | 'not-started' | 'dispatch-observed' | 'backend-started'
  process: 'none-recorded' | 'release-confirmed' | 'settlement-unconfirmed'
  sandboxCode?: SandboxRejectionCode
}

type RecordedToolCompletion = Pick<InterruptedToolCallEvidence, 'toolCallId' | 'toolName' | 'paths'>
  & Partial<Pick<InterruptedToolCallEvidence, 'execution' | 'process' | 'sandboxCode'>>
  & { isError: boolean, receiptSequence: number }

export interface InterruptedToolEvidence {
  calls: readonly InterruptedToolCallEvidence[]
  recorded: readonly RecordedToolCompletion[]
  hasUnattributed: boolean
  truncated: boolean
}

interface Occurrence {
  first: number
  receipt?: number
  isError?: boolean
  preparing?: boolean
  authorized?: boolean
  executing?: boolean
  denied?: boolean
  linked: number
  sealed?: true | SandboxRejectionCode
  ambiguous?: boolean
  evidence: InterruptedToolCallEvidence
}

const maxEvents = 2048
const maxInvocations = 256
const maxCalls = 12
const maxRecorded = 8
const maxHintCharacters = 4096
const maxPaths = 4

function pathHint(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/\p{Cc}/u.test(value)
}

function identity(id: unknown, name: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256 && !/\p{Cc}/u.test(id) && typeof name === 'string' && /^[\w.:-]{1,256}$/u.test(name)
}

export function createInterruptedToolEvidenceReader(database: DatabaseSync): (runId: string) => InterruptedToolEvidence {
  const events = database.prepare(`SELECT sequence, event_type AS type,
    CASE WHEN json_type(payload_json,'$.toolCallId') = 'text' THEN substr(json_extract(payload_json, '$.toolCallId'),1,257) END AS id,
    CASE WHEN json_type(payload_json,'$.toolName') = 'text' THEN substr(json_extract(payload_json, '$.toolName'),1,257) END AS name,
    CASE WHEN event_type = 'tool.completed' THEN json_type(payload_json, '$.isError') END AS result,
    CASE WHEN event_type IN ('tool.started','tool.preparing','tool.completed') AND json_type(payload_json,'$.presentation.path') = 'text' AND (
      (json_extract(payload_json, '$.presentation.card') = 'diff' AND json_extract(payload_json, '$.toolName') IN ('write','edit'))
      OR (json_extract(payload_json, '$.presentation.card') = 'read' AND json_extract(payload_json, '$.toolName') = 'read')
      OR (json_extract(payload_json, '$.presentation.card') = 'search' AND json_extract(payload_json, '$.toolName') IN ('ls','grep','find')))
      THEN substr(json_extract(payload_json, '$.presentation.path'), 1, 1025) END AS path,
    CASE WHEN event_type = 'tool.phase' THEN json_extract(payload_json, '$.timing.executionBasis') END AS basis,
    CASE WHEN event_type = 'tool.denied' THEN json_extract(payload_json, '$.denialCode') IN
      ('APPROVAL_DENIED','APPROVAL_UNAVAILABLE_IN_BACKGROUND','READ_ONLY_PROFILE','SENSITIVE_PATH') END AS preflight
    FROM run_events WHERE run_id = ? AND (event_type IN ('tool.started','tool.preparing','tool.completed','tool.denied')
      OR (event_type = 'tool.phase' AND json_extract(payload_json,'$.timing.phase') = 'executing'))
    ORDER BY sequence DESC LIMIT ?`)
  const invocations = database.prepare(`WITH bindings AS (
    SELECT l.invocation_id AS invocation, coalesce(l.tool_call_id,c.tool_call_id) AS id, coalesce(l.tool_name,c.tool_name) AS name,
      l.tool_call_sequence AS anchor, l.created_at AS at
      FROM run_mutation_leases l LEFT JOIN run_change_invocations c ON c.run_id = l.run_id AND c.id = l.invocation_id
      WHERE l.run_id = ?
    UNION ALL
    SELECT c.id, c.tool_call_id, c.tool_name, NULL, c.created_at FROM run_change_invocations c
      WHERE c.run_id = ? AND NOT EXISTS (SELECT 1 FROM run_mutation_leases l WHERE l.invocation_id = c.id)
    ORDER BY at DESC, invocation DESC LIMIT ?)
    SELECT bindings.*, (SELECT min(p.settlement = 'released') FROM run_mutation_processes p WHERE p.invocation_id = bindings.invocation) AS released
    FROM bindings`)
  const sealedDispatch = database.prepare(`SELECT e.reason, e.process_id, x.execution_id, x.dispatch_id FROM run_mutation_evidence e
    JOIN run_mutation_processes p ON p.invocation_id = e.invocation_id AND p.process_id = e.process_id
    JOIN run_mutation_executions x ON x.invocation_id = e.invocation_id
    WHERE e.invocation_id = ? AND e.kind = 'constructive' AND e.actor = 'system' AND e.outcome = 'applied'
      AND e.related_run_id IS NULL AND p.settlement = 'released' AND x.launch_state = 'settled'
      AND (SELECT count(*) FROM run_mutation_processes WHERE invocation_id = e.invocation_id) = 1
      AND (SELECT count(*) FROM run_mutation_executions WHERE invocation_id = e.invocation_id) = 1
    LIMIT 1`)
  function readSeal(invocation: string) {
    const row = sealedDispatch.get(invocation)
    if (!row || typeof row.process_id !== 'string')
      return
    const dispatch = parseSandboxDispatch(row.process_id)
    if (!dispatch || dispatch.executionId !== row.execution_id || dispatch.dispatchId !== row.dispatch_id)
      return
    if (row.reason === UNSTARTED_LINUX_DISPATCH && dispatch.platform === OPERATING_SYSTEM.Linux)
      return true as const
    return sandboxRejectionCodeSchema.options.find(code => SANDBOX_REJECTION_REASON[code] === row.reason)
  }
  const captures = database.prepare(`SELECT DISTINCT substr(f.relative_path, 1, 1025) AS path
    FROM run_file_change_captures f JOIN run_change_invocations c ON f.invocation_id = c.id
    WHERE c.run_id = ? AND c.id = ? AND c.tool_call_id = ? AND c.tool_name = ?
      AND f.change_set_id = c.run_id AND f.tool_call_id = c.tool_call_id AND f.tool_name = c.tool_name
    ORDER BY path LIMIT ?`)
  return (runId) => {
    assertCommittedRead(database)
    const history = events.all(runId, maxEvents + 1)
    const bindings = invocations.all(runId, runId, maxInvocations + 1)
    const partialHistory = history.length > maxEvents
    let truncated = partialHistory || bindings.length > maxInvocations
    let hasUnattributed = false
    const groups = new Map<string, Occurrence[]>()
    function group(id: string, name: string): Occurrence[] {
      const key = JSON.stringify([id, name])
      const existing = groups.get(key)
      if (existing)
        return existing
      const occurrences: Occurrence[] = []
      groups.set(key, occurrences)
      return occurrences
    }
    function open(id: string, name: string, first: number): Occurrence {
      const item: Occurrence = { first, linked: 0, evidence: { toolCallId: id, toolName: name, paths: [], execution: 'unknown', process: 'none-recorded' } }
      group(id, name).push(item)
      return item
    }
    function addPath(call: Occurrence, path: unknown) {
      const paths = call.evidence.paths
      if (pathHint(path) && !paths.includes(path)) {
        if (paths.length < maxPaths)
          call.evidence.paths = [...paths, path]
        else truncated = true
      }
    }
    for (const row of history.slice(0, maxEvents).reverse()) {
      if (!identity(row.id, row.name)) {
        truncated = true
        continue
      }
      const name = String(row.name)
      const sequence = Number(row.sequence)
      const occurrences = group(row.id, name)
      let call = row.type === 'tool.completed' ? occurrences.findLast(item => !item.receipt) : occurrences.at(-1)
      const repeated = call && !call.receipt && ((row.type === 'tool.preparing' && call.preparing) || (row.type === 'tool.started' && call.authorized))
      if (repeated && call)
        call.ambiguous = true
      if (!call || call.receipt || repeated) {
        call = open(row.id, name, sequence)
        if (repeated)
          call.ambiguous = true
      }
      if (row.type === 'tool.completed') {
        call.receipt = sequence
        if (row.result === 'true' || row.result === 'false')
          call.isError = row.result === 'true'
        addPath(call, row.path)
        continue
      }
      if (row.type === 'tool.preparing')
        call.preparing = true
      if (row.type === 'tool.started')
        call.authorized = true
      if (row.type === 'tool.phase')
        call.executing = true
      if (row.preflight === 1)
        call.denied = true
      if (row.basis === 'backend')
        call.evidence.execution = 'backend-started'
      if (row.basis === 'dispatch' && call.evidence.execution === 'unknown')
        call.evidence.execution = 'dispatch-observed'
      addPath(call, row.path)
    }
    const oldest = Number(history[maxEvents - 1]?.sequence ?? 0)
    for (const row of bindings.slice(0, maxInvocations)) {
      if (!identity(row.id, row.name)) {
        hasUnattributed = true
        continue
      }
      const name = String(row.name)
      const occurrences = group(row.id, name)
      const anchor = row.anchor === null ? null : Number(row.anchor)
      // Unanchored legacy captures cannot distinguish two occurrences of the same call ID.
      if ((anchor === null && occurrences.length > 1) || (partialHistory && (anchor === null || anchor <= oldest))) {
        truncated = true
        continue
      }
      const call = (anchor === null ? occurrences[0] : occurrences.find(item => !item.receipt || item.receipt > anchor)) ?? open(row.id, name, anchor ?? 0)
      if (call.receipt && (!call.isError || !isShellToolName(name)))
        continue
      call.linked++
      if (anchor !== null && row.released === 1 && (isPiShellToolName(name) || name === 'lexora_shell'))
        call.sealed = readSeal(String(row.invocation))
      if (row.released === 0)
        call.evidence.process = 'settlement-unconfirmed'
      if (row.released === 1 && call.evidence.process === 'none-recorded')
        call.evidence.process = 'release-confirmed'
      if (!isShellToolName(name) && name !== 'lexora_host_shell') {
        for (const file of captures.iterate(runId, row.invocation!, row.id, name, maxPaths + 1)) addPath(call, file.path)
      }
    }
    const all = [...groups.values()].flat()
    const missing = all.filter(item => !item.receipt).sort((a, b) => b.first - a.first)
    const missingIds = new Set(missing.map(item => item.evidence.toolCallId))
    const receipts = all.filter((item) => {
      if (item.isError === undefined)
        return false
      if (missingIds.has(item.evidence.toolCallId)) {
        truncated = true
        return false
      }
      return true
    }).sort((a, b) => b.receipt! - a.receipt!)
    let pathBudget = maxHintCharacters
    const boundedPaths = (paths: readonly string[]) => paths.filter((path) => {
      if (path.length > pathBudget) {
        truncated = true
        return false
      }
      pathBudget -= path.length
      return true
    })
    function project(item: Occurrence): InterruptedToolCallEvidence {
      if (item.ambiguous)
        return { ...item.evidence, paths: [], execution: 'unknown', process: 'none-recorded' }
      const evidence = { ...item.evidence, paths: boundedPaths(item.evidence.paths) }
      if (bindings.length > maxInvocations && evidence.process === 'release-confirmed')
        evidence.process = 'settlement-unconfirmed'
      if (!truncated && !hasUnattributed && !item.executing && evidence.execution === 'unknown'
        && ((item.denied && !item.authorized && !item.linked) || (item.sealed && item.linked === 1))) {
        evidence.execution = 'not-started'
        if (typeof item.sealed === 'string')
          evidence.sandboxCode = item.sealed
      }
      return evidence
    }
    return {
      calls: missing.slice(0, maxCalls).map(project),
      recorded: receipts.slice(0, maxRecorded).map((item) => {
        const { toolCallId, toolName, paths, ...facts } = project(item)
        return { toolCallId, toolName, isError: item.isError!, receiptSequence: item.receipt!, paths, ...item.isError && isShellToolName(toolName) ? facts : {} }
      }),
      truncated: truncated || missing.length > maxCalls || receipts.length > maxRecorded || missing.some(item => item.ambiguous),
      hasUnattributed,
    }
  }
}
