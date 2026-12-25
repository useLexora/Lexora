import type { Api, AssistantMessage, Model, ToolCall } from '@earendil-works/pi-ai'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { BuddyExecutionProfile } from '../../../../../shared/permissions/executionProfile'
import type { CodemodeMode } from '../../../../../shared/runtime/runtimePreferences'
import type { AuthorizedToolExecution, DeniedToolExecution } from '../../events/projectPiEvent'
import type { CodemodeRuntimeOptions } from '../../extensions/codemodeExtension'
import type { BuddySessionExtensionServices } from '../../extensions/createBuddySessionExtensions'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RUNTIME_PREFERENCES } from '../../../../../shared/runtime/runtimePreferences'
import { ApprovalCancelledError } from '../../../approvals/ApprovalService'
import { MutationCoordinator } from '../../../changes/MutationCoordinator'
import { FileResourceCoordinator } from '../../../files/FileResourceCoordinator'
import { NativeFileEngine } from '../../../files/NativeFileEngine'
import * as worker from '../../codemode/launch'
import { compactToolGuidelines } from '../../context/compactToolGuidelines'
import { createEstimatedContextUsage } from '../../context/contextUsageBreakdown'
import { CodemodeWorkerPool } from '../../execution/CodemodeWorkerPool'
import { CODEMODE_EXTENSION, CodemodeCleanupIncompleteError, createCodemodeCapability } from '../../extensions/codemodeExtension'
import { createBuddySessionExtensions } from '../../extensions/createBuddySessionExtensions'
import { createReusableBuddySession } from '../createReusableBuddySession'
import { createIsolatedBuddyContextSnapshot, createIsolatedBuddySession } from './isolatedBuddySession'

type FixtureCall = Pick<ToolCall, 'name' | 'arguments'>

const cleanups: (() => Promise<void>)[] = []
let workers: CodemodeWorkerPool
beforeEach(() => {
  workers = new CodemodeWorkerPool()
  workers.configure({ codemodeWorkerLimit: 2, codemodeOverflow: 'wait' })
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  workers.dispose()
})

describe('codemode runtime preference', () => {
  it.each(['on', 'only'] as const)('keeps collaboration control available only as a native model tool, mode=%s', async (mode) => {
    const fixture = await createFixture()
    fixture.apply(mode)
    await fixture.turn({ name: 'codemode', arguments: { code: 'text({ callable: "lexora_agents" in tools, listed: ALL_TOOLS.some(tool => tool.name === "lexora_agents") });' } })
    expect(fixture.requests.at(-1)?.names).toContain('lexora_agents')
    expect(fixture.lastResult()).toContain('"callable":false')
    expect(fixture.lastResult()).toContain('"listed":false')
    await fixture.turn({ name: 'lexora_agents', arguments: { operation: 'status' } })
    expect(fixture.lastResult()).toBe('{"status":"working","updates":[]}')
  })

  it('rejects direct writes in only mode before authorization while keeping script writes available', async () => {
    const fixture = await createFixture('workspace_write')
    const path = join(fixture.cwd, 'allowed.txt')
    const write = (content: string) => fixture.turn({ name: 'write', arguments: { path: 'allowed.txt', content } })
    fixture.apply('on')
    await write('direct')
    expect(await readFile(path, 'utf8')).toBe('direct')

    fixture.apply('only')
    await write('forged')
    expect(fixture.requests.at(-1)?.names).not.toContain('write')
    expect(await readFile(path, 'utf8')).toBe('direct')
    expect(fixture.lastResult()).toContain('Tool write not found')
    expect(fixture.authorized.map(call => call.toolName)).toEqual(['write'])

    await fixture.turn({ name: 'codemode', arguments: { code: 'await tools.write({ path: "allowed.txt", content: "nested" })' } })
    expect(await readFile(path, 'utf8')).toBe('nested')
    expect(fixture.authorized.map(call => call.toolName)).toEqual(['write', 'codemode', 'write'])

    for (const mode of ['on', 'off'] as const) {
      fixture.apply(mode)
      await write(mode)
      expect(fixture.requests.at(-1)?.names).toContain('write')
      expect(await readFile(path, 'utf8')).toBe(mode)
    }
  })

  it('cannot be enabled through discovery or expose host globals', async () => {
    const fixture = await createFixture()
    fixture.apply('off')
    await fixture.turn({ name: 'lexora_tool_search', arguments: { toolNames: ['codemode'] } })
    expect(fixture.requests.at(-1)?.names).not.toContain('codemode')
    expect(fixture.lastResult()).toContain('"notFound":["codemode"]')
    expect(fixture.requests.at(-1)?.prompt).not.toMatch(/\bawait api\(/)

    fixture.apply('on')
    await fixture.turn({ name: 'codemode', arguments: { code: 'text({ node: typeof process, network: typeof fetch, models: typeof models });' } })
    expect(fixture.lastResult()).toContain('"node":"undefined"')
    expect(fixture.lastResult()).toContain('"network":"undefined"')
    expect(fixture.lastResult()).toContain('"models":"undefined"')
    expect(fixture.requests.at(-1)?.names).toContain('codemode')
    expect(fixture.requests.at(-1)?.names).toContain('read')
    expect(fixture.requests.at(-1)?.prompt).toContain('await api("namespace")')

    for (const mode of ['only', 'off', 'on'] as const) {
      fixture.apply(mode)
      await fixture.turn()
      expect(fixture.requests.at(-1)?.names.includes('codemode')).toBe(mode !== 'off')
      expect(fixture.requests.at(-1)?.names.includes('read')).toBe(mode !== 'only')
      expect(fixture.requests.at(-1)?.names.includes('write')).toBe(mode !== 'only')
      expect(/\bawait api\(/.test(fixture.requests.at(-1)!.prompt)).toBe(mode !== 'off')
      expect((await fixture.preview())?.toolTokens).toBe(fixture.requests.at(-1)?.toolTokens)
    }
  })

  it('keeps the active run mode and applies a changed mode on the next run', async () => {
    const fixture = await createFixture()
    const pending = fixture.turn({ name: 'codemode', arguments: { code: 'text(await tools.lexora_gate({ value: 1 }));' } })
    await vi.waitFor(() => expect(fixture.gates).toHaveLength(1))
    fixture.apply('only')
    fixture.gates[0]!.release()
    await pending
    expect(fixture.requests.at(-1)?.names).toContain('read')
    await fixture.turn()
    expect(fixture.requests.at(-1)?.names).not.toContain('read')
    expect(fixture.requests.at(-1)?.names).toContain('codemode')
  })

  it('retains rules not fully covered by the current inline catalog', () => {
    const section = 'Active tool guidelines:\n- Inline rule.\n- Inline rule. Keep the safety constraint.\n- Unlisted tool rule.'
    const messages = [{ role: 'system' as const, content: '', sections: { buddy_tool_guidelines: section, codemode: '<codemode>\n- Inline rule.\n</codemode>' }, toolsAdded: [{ name: 'codemode', description: 'Run a script.', parameters: Type.Object({}) }], timestamp: 0 }]
    expect(compactToolGuidelines(messages)[0]).toMatchObject({ sections: { buddy_tool_guidelines: 'Active tool guidelines:\n- Inline rule. Keep the safety constraint.\n- Unlisted tool rule.' } })
    expect(messages[0]!.sections.buddy_tool_guidelines).toBe(section)
    expect(compactToolGuidelines([...messages, { role: 'system', content: '', toolsRemoved: [{ name: 'codemode' }], timestamp: 1 }])[0]).toBe(messages[0])
  })

  it('keeps inlined tool rules once in requests without rewriting the journal', async () => {
    const fixture = await createFixture()
    fixture.apply('only')
    await fixture.turn()
    const request = fixture.requests.at(-1)!
    const description = request.tools.find(tool => tool.name === 'codemode')!.description
    const journal = JSON.stringify(fixture.session.sessionManager.getEntries())
    const rule = '- Use write only for new files or complete rewrites.'
    expect(description).not.toContain(rule)
    expect(request.prompt).toContain('<codemode>')
    expect(request.prompt.split(rule)).toHaveLength(2)
    expect(journal).toContain(rule)
    expect(request.prompt).toContain('Use codemode to batch independent tool calls')
    expect(request.prompt).toContain('Keep dependent calls and mutations sequential')
    expect(request.prompt).toContain('Complete bounded tasks directly by default.')

    fixture.apply('off')
    await fixture.turn()
    expect(fixture.requests.at(-1)!.prompt).toContain(rule)
  })

  it('authorizes nested tools individually and keeps their parent and bounded journal records', async () => {
    const fixture = await createFixture('workspace_write')
    const outside = join(fixture.root, 'outside.txt')
    await writeFile(outside, 'unchanged')
    fixture.apply('only')
    await fixture.turn({
      name: 'codemode',
      arguments: {
        code: `const results = await Promise.allSettled([tools.read({ path: "allowed.txt" }), tools.write({ path: ${JSON.stringify(outside)}, content: "blocked" })]); for (const result of results) text(result.status === "fulfilled" ? result.value : result.reason.message);`,
      },
    })
    expect(fixture.lastResult()).toContain('allowed content')
    expect(fixture.lastResult()).toContain('APPROVAL_DENIED')
    expect(await readFile(outside, 'utf8')).toBe('unchanged')
    const nested = fixture.events.flatMap(event => event.type === 'tool_execution_end' && event.parentToolCallId ? [event] : [])
    expect(nested).toEqual(expect.arrayContaining([
      expect.objectContaining({ parentToolCallId: 'call-1', toolCallId: expect.stringMatching(/^call-1\/\d+$/), toolName: 'read', isError: false }),
      expect.objectContaining({ parentToolCallId: 'call-1', toolCallId: expect.stringMatching(/^call-1\/\d+$/), toolName: 'write', isError: true }),
    ]))
    expect(new Set(nested.map(event => event.toolCallId)).size).toBe(2)
    expect(fixture.authorized.map(call => call.toolName)).toEqual(['codemode', 'read'])
    expect(fixture.denied).toEqual([expect.objectContaining({ toolName: 'write', denialCode: 'APPROVAL_DENIED' })])
    const result = fixture.session.messages.find(message => message.role === 'toolResult')
    expect(result).toMatchObject({ toolName: 'codemode', nestedCalls: {
      complete: true,
      calls: [{ name: 'read', status: 'ok' }, { name: 'write', status: 'error' }],
    } })
    const journal = fixture.session.sessionManager.getEntries().filter(entry => entry.type === 'message' && entry.message.role === 'toolResult')
    expect(journal).toHaveLength(1)
  })

  it('keeps read-only file protection for scripts', async () => {
    const fixture = await createFixture('read_only')
    fixture.apply('only')
    await fixture.turn({ name: 'codemode', arguments: { code: 'await tools.write({ path: "allowed.txt", content: "blocked" });' } })
    expect(fixture.lastResult()).toContain('READ_ONLY_PROFILE')
    expect(await readFile(join(fixture.cwd, 'allowed.txt'), 'utf8')).toBe('allowed content')
  })

  it('interrupts runaway microtasks that cannot reach a host tool', async () => {
    const code = 'while (true) { await Promise.resolve(); }'
    const fixture = await createFixture('read_only', { computeTimeoutMs: 100 })
    fixture.apply('on')
    await fixture.turn({ name: 'codemode', arguments: { code } })
    expect(fixture.lastResult()).toContain('100 ms compute budget')
    expect(fixture.session.isStreaming).toBe(false)
    expect(fixture.gates).toHaveLength(0)
  })

  it('excludes host tool waiting from computation and accumulates computation across awaits', async () => {
    const fixture = await createFixture('read_only', { computeTimeoutMs: 500 })
    fixture.apply('on')
    const waiting = fixture.turn({ name: 'codemode', arguments: { code: 'await tools.lexora_gate({ value: 0 }); text("wait completed");' } })
    await vi.waitFor(() => expect(fixture.gates).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 600))
    fixture.gates[0]!.release()
    await waiting
    expect(fixture.lastResult()).toContain('wait completed')

    // The first two slices leave 200 ms for scheduling on a busy CI host.
    // Each slice fits individually, but the third crosses the shared limit.
    const computing = fixture.turn({ name: 'codemode', arguments: { code: 'for (let i = 1; i <= 3; i++) { const start = Date.now(); const duration = i === 3 ? 350 : 150; while (Date.now() - start < duration) {} await tools.lexora_gate({ value: i }); } text("budget reset incorrectly");' } })
    for (let index = 1; index <= 2; index++) {
      await vi.waitFor(() => expect(fixture.gates).toHaveLength(index + 1))
      fixture.gates[index]!.release()
    }
    await computing
    expect(fixture.lastResult()).toContain('500 ms compute budget')
    expect(fixture.lastResult()).not.toContain('budget reset incorrectly')
    expect(fixture.gates).toHaveLength(3)
  })

  it('bounds parallel calls and drains waiting calls in order', async () => {
    const fixture = await createFixture('read_only', { computeTimeoutMs: 1000, maxPendingToolCalls: 2, maxQueuedToolCalls: 4 })
    fixture.apply('on')
    const task = fixture.turn({ name: 'codemode', arguments: { code: 'text(await Promise.all([0, 1, 2, 3, 4, 5].map(value => tools.lexora_gate({ value }))));' } })
    await vi.waitFor(() => expect(fixture.gates.map(gate => gate.value)).toEqual([0, 1]))
    for (let index = 0; index < 6; index++) {
      fixture.gates[index]!.release()
      if (index < 4)
        await vi.waitFor(() => expect(fixture.gates).toHaveLength(index + 3))
    }
    await task
    expect(fixture.gates.map(gate => gate.value)).toEqual([0, 1, 2, 3, 4, 5])
    expect(fixture.maximumActive()).toBe(2)
  })

  it('cancels active calls and never starts queued calls when the queue overflows', async () => {
    const fixture = await createFixture('read_only', { maxPendingToolCalls: 2, maxQueuedToolCalls: 1 })
    fixture.apply('on')
    await fixture.turn({ name: 'codemode', arguments: { code: 'await Promise.all([0, 1, 2, 3].map(value => tools.lexora_gate({ value })));' } })
    expect(fixture.lastResult()).toContain('Too many queued tool calls')
    expect(fixture.lastResult()).toContain('Inspect any completed actions')
    expect(fixture.gates.map(gate => gate.value)).toEqual([0, 1])
    expect(fixture.gates.every(gate => gate.signal.aborted)).toBe(true)
  })

  it('completes nested write and edit, retaining their side effects after a later script error', async () => {
    const fixture = await createFixture('workspace_write')
    fixture.apply('on')
    await fixture.turn({ name: 'codemode', arguments: { code: 'await tools.write({ path: "allowed.txt", content: "completed write" }); await tools.edit({ path: "allowed.txt", oldText: "completed write", newText: "completed edit" }); throw new Error("later step failed");' } })
    expect(await readFile(join(fixture.cwd, 'allowed.txt'), 'utf8')).toBe('completed edit')
    expect(fixture.lastResult()).toContain('later step failed')
    expect(fixture.lastResult()).toContain('do not replay the entire script')
    expect(fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)).toMatchObject({ nestedCalls: { complete: true, calls: [{ name: 'write', status: 'ok' }, { name: 'edit', status: 'ok' }] } })
  })

  it('executes large nested arguments while storing only their byte count', async () => {
    const fixture = await createFixture('workspace_write')
    fixture.apply('on')
    const args = { path: 'allowed.txt', content: '长'.repeat(3000) }
    await fixture.turn({ name: 'codemode', arguments: { code: 'await tools.write({ path: "allowed.txt", content: "长".repeat(3000) })' } })
    expect(await readFile(join(fixture.cwd, args.path), 'utf8')).toBe(args.content)
    const result = fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)
    expect(result?.nestedCalls).toMatchObject({
      complete: false,
      calls: [{ status: 'ok', name: 'write', argumentsBytes: new TextEncoder().encode(JSON.stringify(args)).length }],
    })
    expect(result?.nestedCalls?.calls[0]).not.toHaveProperty('arguments')
  })

  it('waits for nested tool cleanup before releasing a failed script turn', async () => {
    const fixture = await createFixture()
    fixture.apply('on')
    let settled = false
    const task = fixture.turn({ name: 'codemode', arguments: { code: 'await Promise.all([tools.lexora_wait({}), tools.lexora_gate({ value: 0 }).then(() => { throw new Error("stop-script"); })]);' } }).then(() => {
      settled = true
    })
    const signal = await fixture.waiting.promise
    try {
      await vi.waitFor(() => expect(fixture.gates).toHaveLength(1))
      fixture.gates[0]!.release()
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      expect(settled).toBe(false)
      expect(fixture.session.isStreaming).toBe(true)
    }
    finally {
      fixture.cleanup.resolve()
      await task
    }
    expect(fixture.lastResult()).toContain('stop-script')
    expect(fixture.controller.signal.aborted).toBe(false)
    expect(fixture.session.isStreaming).toBe(false)
    await fixture.turn()
    expect(fixture.session.messages.at(-1)).toMatchObject({ content: [{ type: 'text', text: 'Done' }] })
  })

  it('keeps the fifth script queued beyond 60 seconds and starts its execution deadline after admission', async () => {
    workers = new CodemodeWorkerPool()
    workers.configure({ codemodeWorkerLimit: 4, codemodeOverflow: 'wait' })
    const fixtures = await Promise.all(Array.from({ length: 5 }, () => createFixture()))
    for (const fixture of fixtures)
      fixture.apply('on')
    const turns = fixtures.slice(0, 4).map(fixture => fixture.turn({ name: 'codemode', arguments: { code: 'await tools.lexora_gate({ value: 1 });' } }))
    try {
      await vi.waitFor(() => expect(fixtures.slice(0, 4).every(fixture => fixture.gates.length === 1)).toBe(true))
      let finished = false
      const waiting = fixtures[4]!.turn({ name: 'codemode', arguments: { code: '// @options: {"timeout_ms": 1000}\ntext(await tools.lexora_gate({ value: 5 }));' } }).then(() => {
        finished = true
      })
      turns.push(waiting)
      await vi.waitFor(() => expect(fixtures[4]!.phases.some(event => event.phase === 'queued')).toBe(true))
      await new Promise(resolve => setTimeout(resolve, 61_000))
      expect(finished).toBe(false)
      expect(fixtures[4]!.gates).toHaveLength(0)
      fixtures[0]!.gates[0]!.release()
      await turns[0]
      await vi.waitFor(() => expect(fixtures[4]!.gates).toHaveLength(1))
      fixtures[4]!.gates[0]!.release()
      await waiting
      expect(fixtures[4]!.lastResult()).toContain('Script completed')
      expect(fixtures[4]!.gates.map(gate => gate.value)).toEqual([5])
      expect(fixtures[4]!.phases.filter(event => event.phase === 'queued')).toHaveLength(1)
    }
    finally {
      await Promise.all(fixtures.map(fixture => fixture.reusable.abort()))
      await Promise.allSettled(turns)
    }
  }, 75_000)

  it('applies raised, lowered and unlimited capacity to live sessions without stopping running scripts', async () => {
    workers.configure({ codemodeWorkerLimit: 1, codemodeOverflow: 'wait' })
    const fixtures = await Promise.all(Array.from({ length: 6 }, () => createFixture()))
    const turns: Promise<void>[] = []
    try {
      for (const fixture of fixtures) {
        fixture.apply('on')
        turns.push(fixture.turn({ name: 'codemode', arguments: { code: 'text(await tools.lexora_gate({ value: 1 }));' } }))
        await vi.waitFor(() => expect(fixture.events.some(event => event.type === 'tool_execution_start' && event.toolName === 'codemode')).toBe(true))
      }
      await vi.waitFor(() => expect(fixtures[0]!.gates).toHaveLength(1))
      expect(fixtures.slice(1).every(fixture => fixture.gates.length === 0)).toBe(true)
      workers.configure({ codemodeWorkerLimit: 2, codemodeOverflow: 'wait' })
      await vi.waitFor(() => expect(fixtures[1]!.gates).toHaveLength(1))
      workers.configure({ codemodeWorkerLimit: 1, codemodeOverflow: 'wait' })
      expect(fixtures.slice(0, 2).every(fixture => !fixture.gates[0]!.signal.aborted)).toBe(true)
      fixtures[0]!.gates[0]!.release()
      await turns[0]
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(fixtures.slice(2).every(fixture => fixture.gates.length === 0)).toBe(true)
      workers.configure({ codemodeWorkerLimit: 'unlimited', codemodeOverflow: 'reject' })
      await vi.waitFor(() => expect(fixtures.slice(1).every(fixture => fixture.gates.length === 1)).toBe(true))
      for (const fixture of fixtures.slice(1))
        fixture.gates[0]!.release()
      await Promise.all(turns)
      expect(fixtures.every(fixture => fixture.lastResult().includes('Script completed'))).toBe(true)
    }
    finally {
      await Promise.all(fixtures.map(fixture => fixture.reusable.abort()))
      await Promise.allSettled(turns)
    }
  })

  it('rejects a new script immediately at capacity without side effects and allows a later call', async () => {
    workers.configure({ codemodeWorkerLimit: 1, codemodeOverflow: 'reject' })
    const [first, second] = await Promise.all([createFixture(), createFixture()])
    first.apply('on')
    second.apply('on')
    const running = first.turn({ name: 'codemode', arguments: { code: 'await tools.lexora_gate({ value: 1 });' } })
    try {
      await vi.waitFor(() => expect(first.gates).toHaveLength(1))
      await second.turn({ name: 'codemode', arguments: { code: 'await tools.lexora_gate({ value: 2 });' } })
      expect(second.lastResult()).toContain('CodeMode capacity is full')
      expect(second.lastResult()).toContain('The script did not start.')
      expect(second.gates).toHaveLength(0)
      first.gates[0]!.release()
      await running
      await second.turn({ name: 'codemode', arguments: { code: 'text("available again");' } })
      expect(second.lastResult()).toContain('Script completed')
      expect(second.lastResult()).toContain('available again')
    }
    finally {
      await first.reusable.abort()
      await running
    }
  })

  it('admits sessions in FIFO order after active cancellation and completed turns', async () => {
    const capacity = 2
    const fixtures = await Promise.all(Array.from({ length: 5 }, () => createFixture('read_only')))
    const turns: Promise<void>[] = []
    const code = 'text(await tools.lexora_gate({ value: 1 }));'
    try {
      for (const [index, fixture] of fixtures.entries()) {
        fixture.apply('on')
        turns.push(fixture.turn({ name: 'codemode', arguments: { code } }))
        await vi.waitFor(() => expect(fixture.events.some(event => event.type === 'tool_execution_start' && event.toolName === 'codemode')).toBe(true))
        if (index < capacity)
          await vi.waitFor(() => expect(fixture.gates).toHaveLength(1))
      }
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(fixtures.map(fixture => fixture.gates.length)).toEqual(fixtures.map((_, index) => index < capacity ? 1 : 0))
      for (let index = 0; index < fixtures.length; index++) {
        if (index === 0) {
          await fixtures[index]!.reusable.abort()
          expect(fixtures[index]!.gates[0]!.signal.aborted).toBe(true)
        }
        else {
          fixtures[index]!.gates[0]!.release()
        }
        await turns[index]
        if (index + capacity < fixtures.length) {
          await vi.waitFor(() => expect(fixtures[index + capacity]!.gates).toHaveLength(1))
          expect(fixtures.slice(index + capacity + 1).every(fixture => fixture.gates.length === 0)).toBe(true)
        }
      }
      expect(fixtures.slice(1).every(fixture => fixture.lastResult().includes('Script completed'))).toBe(true)
    }
    finally {
      await Promise.all(fixtures.map(fixture => fixture.reusable.abort()))
      await Promise.allSettled(turns)
    }
  })

  it('removes a cancelled waiting script without starting nested tools', async () => {
    const [first, second, third, fourth] = await Promise.all(Array.from({ length: 4 }, () => createFixture('read_only')))
    const fixtures = [first, second, third, fourth]
    for (const fixture of fixtures)
      fixture.apply('on')
    const code = 'text(await tools.lexora_gate({ value: 1 }));'
    const turns = [first.turn({ name: 'codemode', arguments: { code } }), second.turn({ name: 'codemode', arguments: { code } })]
    try {
      await vi.waitFor(() => expect(first.gates.length + second.gates.length).toBe(2))
      const waiting = third.turn({ name: 'codemode', arguments: { code } })
      turns.push(waiting)
      await vi.waitFor(() => expect(third.events.some(event => event.type === 'tool_execution_start' && event.toolName === 'codemode')).toBe(true))
      const successor = fourth.turn({ name: 'codemode', arguments: { code } })
      turns.push(successor)
      await third.reusable.abort()
      await waiting
      const result = third.events.filter(event => event.type === 'tool_execution_end' && event.toolName === 'codemode').at(-1)
      expect(result).toMatchObject({ isError: true, result: { details: { calls: [], cleanup: { toolCalls: 'completed', worker: 'exited' } } } })
      expect(JSON.stringify(result)).toContain('The script did not start.')
      expect(JSON.stringify(result)).toContain('Script aborted:')
      expect(third.gates).toHaveLength(0)
      first.gates[0]!.release()
      await turns[0]
      await vi.waitFor(() => expect(fourth.gates).toHaveLength(1))
      fourth.gates[0]!.release()
      second.gates[0]!.release()
      await Promise.all(turns)
      expect(fourth.lastResult()).toContain('Script completed')
      expect(third.gates).toHaveLength(0)
    }
    finally {
      await Promise.all(fixtures.map(fixture => fixture.reusable.abort()))
      await Promise.allSettled(turns)
    }
  })

  it('aborts active nested calls without admitting queued or later calls', async () => {
    const fixture = await createFixture('read_only', { maxPendingToolCalls: 2, maxQueuedToolCalls: 4 })
    fixture.apply('on')
    const task = fixture.turn({ name: 'codemode', arguments: { code: 'await Promise.all([0, 1, 2, 3, 4, 5].map(value => tools.lexora_gate({ value }))); await tools.lexora_gate({ value: 6 });' } })
    try {
      await vi.waitFor(() => expect(fixture.gates).toHaveLength(2))
      await fixture.reusable.abort()
      await task
      expect(fixture.gates.map(gate => gate.value)).toEqual([0, 1])
      expect(fixture.gates.every(gate => gate.signal.aborted)).toBe(true)
      expect(fixture.lastResult()).not.toContain('Script completed')
      const cancelled = fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)
      expect(cancelled).toMatchObject({ isError: true })
      await fixture.turn({ name: 'codemode', arguments: { code: 'text("new turn");' } })
      expect(fixture.lastResult()).toContain('new turn')
    }
    finally {
      await fixture.reusable.abort()
      await task
    }
  })

  it('bounds uncooperative cleanup, rejects false success and quarantines the original session', async () => {
    const fixture = await createFixture('read_only', { cleanupTimeoutMs: 50 })
    fixture.apply('on')
    const task = fixture.turn({ name: 'codemode', arguments: { code: 'tools.lexora_wait({}); return "not finished";' } })
    const rejected = expect(task).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
    const signal = await fixture.waiting.promise
    try {
      await rejected
      expect(signal.aborted).toBe(true)
      expect(fixture.lastResult()).toContain('Script failed')
      expect(fixture.lastResult()).toContain('Cleanup is incomplete')
      expect(fixture.lastResult()).not.toContain('Script completed')
      expect(fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)).toMatchObject({
        isError: true,
        details: { cleanup: { toolCalls: 'pending', worker: 'exited' }, calls: [expect.objectContaining({ status: 'cancelled' })] },
      })
      expect(() => fixture.disposeCodemode()).toThrow(CodemodeCleanupIncompleteError)
      const requests = fixture.requests.length
      await expect(fixture.turn()).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
      expect(fixture.requests).toHaveLength(requests)
      fixture.cleanup.resolve()
      await fixture.cleanupPending()
      expect(() => fixture.disposeCodemode()).not.toThrow()
      await expect(fixture.turn()).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
      expect(fixture.requests).toHaveLength(requests)
    }
    finally {
      fixture.cleanup.resolve()
      await fixture.cleanupPending()
    }
  })

  it('settles cancellation even when a nested tool ignores abort and does not launch its continuation', async () => {
    const fixture = await createFixture('read_only', { cleanupTimeoutMs: 50 })
    fixture.apply('on')
    const task = fixture.turn({ name: 'codemode', arguments: { code: 'await tools.lexora_wait({}); await tools.lexora_gate({ value: 9 });' } })
    const rejected = expect(task).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
    const signal = await fixture.waiting.promise
    try {
      fixture.controller.abort()
      await fixture.reusable.abort()
      await rejected
      expect(signal.aborted).toBe(true)
      expect(fixture.session.isStreaming).toBe(false)
      expect(fixture.gates).toHaveLength(0)
      expect(fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)).toMatchObject({
        isError: true,
        nestedCalls: { complete: false, calls: [expect.objectContaining({ status: 'unfinished' })] },
      })
      const result = fixture.lastResult()
      fixture.cleanup.resolve()
      await fixture.cleanupPending()
      expect(fixture.gates).toHaveLength(0)
      expect(fixture.lastResult()).toBe(result)
      const completed = fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)
      expect(completed?.nestedCalls?.calls[0]?.status).toBe('unfinished')
    }
    finally {
      fixture.cleanup.resolve()
      await fixture.cleanupPending()
    }
  })

  it('keeps concurrent incomplete cleanups degraded until every nested execution settles', async () => {
    const fixture = await createFixture('read_only', { cleanupTimeoutMs: 50 })
    fixture.apply('on')
    const task = fixture.turn(Array.from({ length: 2 }, () => ({ name: 'codemode', arguments: { code: 'await tools.lexora_wait({});' } })))
    const rejected = expect(task).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
    try {
      await vi.waitFor(() => expect(fixture.waits).toHaveLength(2))
      await fixture.reusable.abort()
      await rejected
      expect(fixture.cleanupPromises).toHaveLength(2)
      expect(fixture.waits.every(wait => wait.signal.aborted)).toBe(true)
      expect(() => fixture.disposeCodemode()).toThrow(CodemodeCleanupIncompleteError)

      fixture.waits[0]!.release()
      await Promise.race(fixture.cleanupPromises)
      expect(() => fixture.disposeCodemode()).toThrow(CodemodeCleanupIncompleteError)
      await expect(fixture.turn()).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)

      fixture.waits[1]!.release()
      await fixture.cleanupPending()
      expect(() => fixture.disposeCodemode()).not.toThrow()
      await expect(fixture.turn()).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
    }
    finally {
      fixture.cleanup.resolve()
      await fixture.reusable.abort()
      await fixture.cleanupPending()
      await rejected
    }
  })

  it('retains worker admission until real exit, not stop acknowledgement', async () => {
    const [first, second, third] = await Promise.all(Array.from({ length: 3 }, () => createFixture('read_only', { cleanupTimeoutMs: 50 })))
    for (const fixture of [first, second, third])
      fixture.apply('on')
    const launch = worker.launchCodemode
    const exit = Promise.withResolvers<void>()
    const delayed = vi.spyOn(worker, 'launchCodemode').mockImplementation(() => {
      const { child, closed } = launch()
      return { child, closed: closed.then(() => exit.promise) }
    })
    try {
      for (const fixture of [first, second]) {
        await expect(fixture.turn({ name: 'codemode', arguments: { code: 'return "response is not exit";' } })).rejects.toBeInstanceOf(CodemodeCleanupIncompleteError)
        expect(fixture.lastResult()).toContain('Script failed')
        expect(fixture.session.messages.filter(message => message.role === 'toolResult').at(-1)).toMatchObject({
          details: { cleanup: { toolCalls: 'completed', worker: 'pending' } },
        })
      }
      workers.configure({ codemodeWorkerLimit: 2, codemodeOverflow: 'reject' })
      await third.turn({ name: 'codemode', arguments: { code: 'text("must not be admitted");' } })
      expect(third.lastResult()).toContain('CodeMode capacity is full')
      expect(third.lastResult()).toContain('The script did not start.')
      expect(third.lastResult()).not.toContain('must not be admitted')
    }
    finally {
      delayed.mockRestore()
      exit.resolve()
      await Promise.all([first.cleanupPending(), second.cleanupPending()])
    }
    await third.turn({ name: 'codemode', arguments: { code: 'text("capacity released");' } })
    expect(third.lastResult()).toContain('Script completed')
    expect(third.lastResult()).toContain('capacity released')
  })

  it('cancels a nested approval on script timeout while keeping the run authorization lifetime', async () => {
    const fixture = await createFixture('workspace_write')
    const pending = Promise.withResolvers<Parameters<BuddySessionExtensionServices['approvalService']['request']>[0]>()
    fixture.approvals.request = async (input) => {
      pending.resolve(input)
      await new Promise<void>((resolve) => {
        if (input.signal.aborted)
          resolve()
        else
          input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new ApprovalCancelledError()
    }
    fixture.apply('on')
    const task = fixture.turn({ name: 'codemode', arguments: { code: `// @options: {"timeout_ms": 1000}\nawait tools.write({ path: ${JSON.stringify(join(fixture.root, 'outside.txt'))}, content: "blocked" });` } })
    const approval = await pending.promise
    await task
    expect(fixture.lastResult()).toContain('timed out')
    expect(approval.signal.aborted).toBe(true)
    expect(approval.runSignal?.aborted).toBe(false)
    fixture.controller.abort()
    expect(approval.runSignal?.aborted).toBe(true)
    expect(fixture.authorized.map(call => call.toolName)).toEqual(['codemode'])
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: 'tool_execution_end', toolName: 'write', parentToolCallId: 'call-1', isError: true }))
  })
})

async function createFixture(executionProfile: BuddyExecutionProfile = 'read_only', runtimeOptions?: CodemodeRuntimeOptions) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-codemode-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  await writeFile(join(cwd, 'allowed.txt'), 'allowed content')
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = runtime.getModels().find(model => model.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(model.provider, 'offline-fixture')
  let nextCall: FixtureCall | FixtureCall[] | undefined
  let first = false
  let run = 0
  const requests: { prompt: string, names: string[], toolTokens: number, tools: ReturnType<typeof getCurrentTools> }[] = []
  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    requests.push({ prompt: getCurrentSystemPrompt(context.messages), names: getCurrentTools(context.messages).map(tool => tool.name), toolTokens: createEstimatedContextUsage(context).toolTokens, tools: getCurrentTools(context.messages) })
    const call = first ? nextCall : undefined
    first = false
    return response(target, call, run)
  })
  const waiting = Promise.withResolvers<AbortSignal>()
  const cleanup = Promise.withResolvers<void>()
  const waits: { signal: AbortSignal, release: () => void }[] = []
  const gates: { value: number, signal: AbortSignal, release: () => void }[] = []
  let active = 0
  let maximumActive = 0
  const engine = new NativeFileEngine(join(root, 'file-operations'))
  await engine.ready()
  const fileResources = new FileResourceCoordinator(engine)
  const mutations = new MutationCoordinator({ resources: fileResources })
  cleanups.push(async () => {
    await mutations.dispose()
    await engine.dispose()
  })
  const services: BuddySessionExtensionServices = {
    codemodeWorkers: workers,
    delegation: { pending: () => [], execute: async () => ({ status: 'working', updates: [] }), assertShellExecutionAllowed: () => {} },
    approvalService: { request: async () => ({ approvalId: 'denied-1', decision: 'denied' }) },
    attachmentService: {} as BuddySessionExtensionServices['attachmentService'],
    fileResources,
    mutations,
    changeCaptureService: {
      beginInvocation: async input => ({ invocationId: input.invocationId, runId: input.runId }),
      finishInvocation: async () => ({ complete: true }),
      markPartial: async () => {},
    },
    createCapabilities: async () => [{
      classify: event => ['lexora_wait', 'lexora_gate'].includes(event.toolName) ? { access: 'read', paths: [] } : null,
      disclosure: [{ source: { kind: 'builtin', id: 'wait', title: 'Wait' }, exposure: 'direct', keywords: '', tools: [{ name: 'lexora_wait' }, { name: 'lexora_gate' }] }],
      extension: {
        name: 'lexora-wait-fixture',
        factory(pi) {
          pi.registerTool({
            name: 'lexora_gate',
            label: 'Gate',
            description: 'Controlled parallel operation',
            parameters: Type.Object({ value: Type.Number() }),
            executionMode: 'parallel',
            async execute(_id, { value }, signal) {
              const gate = Promise.withResolvers<void>()
              gates.push({ value, signal: signal!, release: () => gate.resolve() })
              active++
              maximumActive = Math.max(maximumActive, active)
              const abort = () => gate.resolve()
              if (signal?.aborted)
                abort()
              else
                signal?.addEventListener('abort', abort, { once: true })
              try {
                await gate.promise
                return { content: [{ type: 'text', text: String(value) }], details: {} }
              }
              finally {
                signal?.removeEventListener('abort', abort)
                active--
              }
            },
          })
          pi.registerTool({
            name: 'lexora_wait',
            label: 'Wait',
            description: 'Wait until cancelled',
            parameters: Type.Object({}),
            async execute(_id, _arguments, signal) {
              const settled = Promise.withResolvers<void>()
              waits.push({ signal: signal!, release: () => settled.resolve() })
              waiting.resolve(signal!)
              await new Promise<void>((resolve) => {
                if (signal?.aborted)
                  resolve()
                else
                  signal?.addEventListener('abort', () => resolve(), { once: true })
              })
              await Promise.race([cleanup.promise, settled.promise])
              return { content: [{ type: 'text', text: 'Cancelled' }], details: {} }
            },
          })
        },
      },
    }],
    directoryGrants: {} as BuddySessionExtensionServices['directoryGrants'],
  }
  const extensionOptions: Parameters<typeof createBuddySessionExtensions>[0] = {
    canonicalRoot: cwd,
    conversationId: 'codemode-conversation',
    approvalPolicy: 'policy',
    executionProfile,
    grants: [{ canonicalRoot: cwd, root: cwd, grantId: 'workspace-1', kind: 'workspace' }],
    services,
    sessionMode: 'interactive',
    signal: new AbortController().signal,
    spaceId: null,
  }
  const extensions = await createBuddySessionExtensions(extensionOptions)
  cleanups.push(() => extensions.dispose())
  const cleanupPromises: Promise<void>[] = []
  let activeCodemodeMode: CodemodeMode = 'off'
  const runtimeCapability = runtimeOptions && createCodemodeCapability(() => activeCodemodeMode, {
    acquireWorker: (_id, signal) => workers.acquire(signal),
    ...runtimeOptions,
    onCleanupIncomplete(pending) {
      cleanupPromises.push(pending)
      runtimeOptions.onCleanupIncomplete?.(pending)
    },
  })
  const options: Parameters<typeof createIsolatedBuddySession>[0] = {
    agentDir: join(root, 'agent'),
    canonicalRoot: cwd,
    cwd,
    conversationsDirectory: join(root, 'conversations'),
    conversationId: 'codemode-conversation',
    branchId: 'codemode-branch',
    approvalPolicy: 'policy',
    executionProfile,
    model,
    modelRuntime: runtime,
    thinkingLevel: 'off',
    resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
    inProcessExtensions: extensions.inProcessExtensions.map(extension => runtimeCapability && extension.name === CODEMODE_EXTENSION
      ? { ...extension, factory: runtimeCapability.extension.factory }
      : extension),
  }
  const created = await createIsolatedBuddySession(options)
  cleanups.push(() => created.shutdown('quit'))
  cleanups.push(async () => {
    cleanup.resolve()
    await Promise.all(cleanupPromises)
    await runtimeCapability?.dispose?.()
  })
  const { session } = created
  session.settingsManager.setCompactionEnabled(false)
  const events: AgentSessionEvent[] = []
  session.subscribe(event => events.push(event))
  const reusable = createReusableBuddySession({
    session,
    shutdown: created.shutdown,
    assertModelAccess: async () => model,
    runContext: extensions.runContext,
    inputReferences: extensions.inputReferences,
    materializeInput: async input => input.prompt,
    setCodemodeMode: (mode) => {
      activeCodemodeMode = mode
      extensions.setCodemodeMode(mode)
    },
    assertCodemodeReady: runtimeCapability?.assertReady ?? extensions.assertCodemodeReady,
  })
  const controller = new AbortController()
  const phases: { toolCallId: string, phase: string }[] = []
  const authorized: AuthorizedToolExecution[] = []
  const denied: DeniedToolExecution[] = []
  return {
    root,
    cwd,
    session,
    reusable,
    requests,
    async preview() {
      const previewExtensions = await createBuddySessionExtensions(extensionOptions)
      previewExtensions.setCodemodeMode(activeCodemodeMode)
      try {
        return await createIsolatedBuddyContextSnapshot({ ...options, inProcessExtensions: previewExtensions.inProcessExtensions })
      }
      finally {
        await previewExtensions.dispose()
      }
    },
    events,
    waiting,
    cleanup,
    waits,
    cleanupPromises,
    cleanupPending: () => Promise.all(cleanupPromises),
    disposeCodemode: () => runtimeCapability?.dispose?.(),
    approvals: services.approvalService,
    gates,
    maximumActive: () => maximumActive,
    controller,
    authorized,
    phases,
    denied,
    apply: (codemode: CodemodeMode) => reusable.applyPreferences({ ...DEFAULT_RUNTIME_PREFERENCES, codemode }),
    lastResult: () => session.messages.filter(message => message.role === 'toolResult').at(-1)?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '',
    async turn(call?: typeof nextCall) {
      nextCall = call
      first = true
      const release = await reusable.activateTurn({
        generation: 0,
        runId: `run-${++run}`,
        provider: model.provider,
        model: model.id,
        contextWindow: null,
        maxTokens: null,
        signal: controller.signal,
        flushProjectedEvents: async () => {},
        onToolExecutionPhase: event => phases.push(event),
        onToolExecutionAuthorized: async (call) => { authorized.push(call) },
        onToolExecutionDenied: async (call) => { denied.push(call) },
      })
      try {
        await reusable.prompt('Run the requested operation')
      }
      finally {
        release()
      }
    },
  }
}

function response(model: Model<Api>, call: FixtureCall | FixtureCall[] | undefined, run: number) {
  const calls: ToolCall[] = call
    ? Array.isArray(call)
      ? call.map((item, index) => ({ type: 'toolCall', id: `call-${run}-${index}`, ...item }))
      : [{ type: 'toolCall', id: `call-${run}`, ...call }]
    : []
  const message: AssistantMessage = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    role: 'assistant',
    timestamp: Date.now(),
    content: call ? calls : [{ type: 'text', text: 'Done' }],
    stopReason: call ? 'toolUse' : 'stop',
    usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }))
  return stream
}
