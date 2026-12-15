import type { DatabaseSync } from 'node:sqlite'
import type { SshWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import { afterEach, describe, expect, it } from 'vitest'

import { PermissionEngine } from '../../permissions/PermissionEngine'
import { createAutomationRepositories } from '../../storage/automationRepository'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { createAutomationCapability } from '../automationExtension'
import { AutomationService } from '../AutomationService'
import { AUTOMATION_TOOL_NAME } from '../automationToolContract'
import {
  classifyAutomationTool,
  createAutomationTool,
} from '../createAutomationTool'

const databases: DatabaseSync[] = []

afterEach(() => {
  for (const database of databases.splice(0))
    database.close()
})

describe('createAutomationTool', () => {
  it('classifies reads as first-party reads and mutations as always-confirm', () => {
    const service = createService()

    expect(classifyAutomationTool(service, AUTOMATION_TOOL_NAME, {
      operation: 'list',
    })).toEqual({ access: 'read' })

    expect(classifyAutomationTool(service, AUTOMATION_TOOL_NAME, {
      draft: dailyDraft('Daily review'),
      operation: 'upsert',
      requestId: 'create-daily-review',
    })).toMatchObject({
      forceAsk: true,
      approval: {
        automation: {
          executionProfile: 'workspace_write',
          modelMode: 'default',
          name: 'Daily review',
          operation: 'upsert',
          spaceId: null,
          timezone: 'Asia/Shanghai',
        },
      },
    })
  })

  it('requires explicit Linux automation targets before approval and execution, without inheriting a cwd', async () => {
    const linuxWorkspace = { alias: 'project', identity: 'a'.repeat(64), user: 'guest', uid: 1000, home: '/home/guest' }
    const service = createService(linuxWorkspace)
    const capability = createAutomationCapability({ service, linuxWorkspace })
    const signal = new AbortController().signal
    const classify = (input: unknown) => capability.classify({ type: 'tool_call', toolCallId: 'call', toolName: AUTOMATION_TOOL_NAME, input } as never, signal)
    let tool!: ReturnType<typeof createAutomationTool>
    await capability.extension.factory({ registerTool(value: typeof tool) {
      tool = value
    } } as never)
    expect(await classify({ operation: 'list' })).toEqual({ access: 'read' })
    const draft = dailyDraft('Remote review')
    for (const spaceId of [null, undefined, '/home/guest/project', 'C:\\data']) {
      const input = { operation: 'upsert', requestId: 'missing-space', draft: { ...draft, spaceId } }
      expect(await classify(input)).toMatchObject({ blocked: true, reason: 'VALIDATION_FAILED' })
      expect((await execute(tool, input)).details).toMatchObject({ code: 'VALIDATION_FAILED' })
    }
    expect(service.list().items).toEqual([])
    const save = { operation: 'upsert', requestId: 'save', draft: { ...draft, spaceId: 'target-space' } }
    const classification = await classify(save)
    if (!classification || 'blocked' in classification)
      throw new Error('Expected a classified automation mutation')
    expect(classification).toMatchObject({ access: 'write', paths: [], forceAsk: true, approval: { kind: 'automation', automation: { operation: 'upsert', spaceId: 'target-space' } } })
    const request = { ...classification, approvalPolicy: 'policy' as const, approvalAvailable: true, arguments: save, cwd: '/home/guest/project', grants: [], owner: { kind: 'space' as const, id: 'current-space' }, toolName: AUTOMATION_TOOL_NAME }
    await expect(new PermissionEngine().decide({ ...request, profile: 'read_only' })).resolves.toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
    await expect(new PermissionEngine().decide({ ...request, profile: 'workspace_write' })).resolves.toMatchObject({ type: 'ask', kind: 'automation' })
    expect((await execute(tool, save)).details).toMatchObject({ automation: { spaceId: 'target-space' } })
    const automation = service.list().items[0]!
    const target = { automationId: automation.id, expectedRevision: automation.revision, requestId: 'run', operation: 'run_now' }
    const unbind = { ...target, operation: 'upsert', requestId: 'unbind', draft }
    expect(await classify(unbind)).toMatchObject({ blocked: true, reason: 'VALIDATION_FAILED' })
    expect((await execute(tool, unbind)).details).toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(service.get(automation.id)).toEqual(automation)
    expect(await classify(target)).toMatchObject({ approval: { automation: { spaceId: 'target-space' } } })
    expect((await execute(tool, target)).details).toMatchObject({ occurrence: { automationId: automation.id, status: 'queued' } })
    expect(service.listHistory({}).items[0]!.executionSnapshot).toMatchObject({ spaceId: 'target-space', spaceContext: { primaryDirectoryBinding: { id: 'target-root' } } })
  })

  it('can inspect but cannot activate existing unbound automations from a Linux session', async () => {
    const service = createService()
    const local = service.create({ requestId: 'local', draft: dailyDraft('Global') })
    const options = { service, linuxWorkspace: { distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7', distributionName: 'Test Linux', user: 'guest', uid: 1000, home: '/home/guest' } }
    const tool = createAutomationTool(options)
    expect((await execute(tool, { operation: 'get', automationId: local.id })).details).toMatchObject({ automation: { spaceId: null } })
    for (const operation of ['resume', 'run_now']) {
      const input = { operation, automationId: local.id, requestId: operation, expectedRevision: local.revision }
      expect(classifyAutomationTool(service, AUTOMATION_TOOL_NAME, input, options.linuxWorkspace)).toEqual({ blocked: true, reason: 'AUTOMATION_SPACE_UNAVAILABLE' })
      expect((await execute(tool, input)).details).toMatchObject({ code: 'AUTOMATION_SPACE_UNAVAILABLE' })
    }
    expect(service.get(local.id)).toEqual(local)
    expect(service.listHistory({}).items).toEqual([])
  })

  it('uses the product service for idempotent upsert and queues run_now immediately', async () => {
    const service = createService()
    const facts: string[] = []
    service.onDidCommit(event => facts.push(...event.facts.map(fact => fact.kind)))
    const tool = createAutomationTool({ service })

    const created = await execute(tool, {
      draft: dailyDraft('Daily review'),
      operation: 'upsert',
      requestId: 'create-daily-review',
    })
    const replayed = await execute(tool, {
      draft: dailyDraft('Daily review'),
      operation: 'upsert',
      requestId: 'create-daily-review',
    })

    expect(created.details).toMatchObject({
      automation: {
        name: 'Daily review',
        revision: 1,
      },
      operation: 'upsert',
    })
    expect(replayed.details).toEqual(created.details)

    const automation = service.list().items[0]!
    const queued = await execute(tool, {
      automationId: automation.id,
      expectedRevision: automation.revision,
      operation: 'run_now',
      requestId: 'run-daily-review',
    })

    expect(queued.details).toMatchObject({
      occurrence: {
        automationId: automation.id,
        runId: null,
        status: 'queued',
      },
      operation: 'run_now',
      runNowOutcome: 'started',
    })
    expect(facts).toEqual(['definition.created', 'occurrence.queued'])

    const occurrenceId = service.listHistory({ automationId: automation.id }).items[0]!.id
    const changeCount = facts.length
    const repeated = await execute(tool, {
      automationId: automation.id,
      expectedRevision: automation.revision,
      operation: 'run_now',
      requestId: 'run-daily-review-again',
    })
    expect(repeated.details).toMatchObject({
      occurrence: { id: occurrenceId },
      runNowOutcome: 'already_running',
    })
    expect(facts).toHaveLength(changeCount)
  })
})

function createService(ssh?: SshWorkspace): AutomationService {
  const database = (ssh ? openBuddySqliteDatabase : openBuddyDatabase)({ databasePath: ':memory:' })
  databases.push(database)
  if (ssh) {
    const createdAt = '2026-08-24T00:00:00.000Z'
    const root = '/home/guest/target'
    createSpaceRepository(database).create({
      id: 'target-space',
      name: 'Target',
      ssh,
      memoryScope: 'space_only',
      createdAt,
      additionalDirectories: [],
      primaryDirectory: { id: 'target-root', root, canonicalRoot: root, accessGrantedAt: createdAt, resourcesTrustedAt: createdAt },
    })
  }
  return new AutomationService({
    clock: { now: () => Temporal.Instant.from('2026-08-24T00:00:00.000Z') },
    repositories: createAutomationRepositories(database),
  })
}

function dailyDraft(name: string) {
  return {
    executionProfile: 'workspace_write' as const,
    model: { mode: 'default' as const },
    name,
    spaceId: null,
    prompt: `Run ${name}`,
    timing: {
      activeFrom: null,
      activeUntil: null,
      schedule: {
        cadence: 'daily' as const,
        kind: 'calendar' as const,
        localTime: '09:30',
      },
      timezone: 'Asia/Shanghai',
    },
  }
}

async function execute(
  tool: ReturnType<typeof createAutomationTool>,
  input: unknown,
): Promise<{ details: Record<string, unknown> }> {
  return await tool.execute(
    'tool-call-1',
    input as never,
    undefined,
    undefined,
    {} as never,
  ) as unknown as { details: Record<string, unknown> }
}
