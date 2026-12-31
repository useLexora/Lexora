import type { DatabaseSync } from 'node:sqlite'
import type { SkillReference } from '../../../../../shared/skills/skillApi'
import type { RunRecord } from '../../../storage/runRecord'
import type {
  BuddyTurnHandle,
  StartBuddyTurnInput,
} from '../turnTypes'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toPublicRunEvent } from '../../../../../shared/runs/publicRunEvent'
import { AttachmentError } from '../../../attachments/AttachmentError'
import { BuddyDefinitionResolver } from '../../../buddies/BuddyDefinitionResolver'
import { createRunEventLog } from '../../../events/createRunEventLog'
import { RunLifecycleService } from '../../../runs/RunLifecycleService'
import { SkillError } from '../../../skills/skillFiles'
import { SkillService } from '../../../skills/SkillService'
import { prepareTestTurnRequest } from '../../../storage/__tests__/composerDraftTestFixture'
import { BuddyDataPaths } from '../../../storage/BuddyDataPaths'
import { createBuddyRepository } from '../../../storage/buddyRepository'
import { createCommandRequestRepository } from '../../../storage/commandRequestRepository'
import { createConversationMemberRepository } from '../../../storage/conversationMemberRepository'
import { createConversationRepository } from '../../../storage/conversationRepository'
import { openBuddyDatabase } from '../../../storage/database'
import { createExecutionRepository } from '../../../storage/executionRepository'
import { createRunInputRepository } from '../../../storage/runInputRepository'
import { createRunRepository } from '../../../storage/runRepository'
import { createSkillRepository } from '../../../storage/skillRepository'
import { createSpaceRepository } from '../../../storage/spaceRepository'
import { getStorageIsolation } from '../../../storage/StorageIsolation'
import { BuddySessionBlueprintService } from '../../sessions/BuddySessionBlueprintService'
import { BuddyRunExecutionPlanner } from '../BuddyRunExecutionPlanner'
import { BuddyTurnLauncher } from '../BuddyTurnLauncher'
import { createTestExecutionCoordinator } from './executionCoordinatorFixture'

const databases: DatabaseSync[] = []
const directories: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0))
    database.close()
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('buddyTurnLauncher', () => {
  it.each(['resolved', 'rejected'] as const)('leaves the original run queued when a %s planner resumes after isolation', async (outcome) => {
    const fixture = await createFixture()
    fixture.prepareTurn({ spaceId: null })
    const waiting = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    fixture.resolveInputReferences.mockImplementationOnce(async () => {
      entered.resolve()
      await waiting.promise
      if (outcome === 'rejected')
        throw new Error('Preparation failed after isolation')
      return { images: [], documents: [] }
    })
    const launcher = fixture.createLauncher()
    const pending = expect(launcher.launch('run-1')).rejects.toThrow('Storage is isolated')
    await entered.promise
    fixture.storage.isolate(new Error('Unreadable storage'))
    waiting.resolve()
    await pending
    expect(fixture.runs.findById('run-1')?.status).toBe('queued')
    expect(fixture.database.prepare('SELECT COUNT(*) AS total FROM run_events WHERE run_id = ?').get('run-1')?.total).toBe(0)
    await expect(launcher.launch('run-1')).rejects.toThrow('Storage is isolated')
  })

  it('rejects a saved Skill reference missing from the launch resource snapshot', async () => {
    const fixture = await createFixture({ selectedSkill: { id: 'writer-id', name: 'writer', revision: 'old' } })
    fixture.prepareTurn({ spaceId: null })
    await expect(fixture.planner.resolve('run-1')).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    expect(fixture.runs.findById('run-1')?.status).toBe('queued')
  })

  it('persists the rejected Skill input before hooks without exposing internal planning evidence', async () => {
    const f = await createFixture({ selectedSkill: { id: 'writer-id', name: 'writer', revision: 'missing' } })
    f.prepareTurn({ spaceId: null })
    const beforeRun = vi.fn()
    const startTurn = vi.fn()
    const { completion } = await f.createLauncher({ beforeRun, startTurn }).launch('run-1')
    await expect(completion).resolves.toMatchObject({ status: 'failed', errorCode: 'SKILL_CHANGED' })
    expect(beforeRun).not.toHaveBeenCalled()
    expect(startTurn).not.toHaveBeenCalled()
    const events = await f.eventLog.read('run-1')
    expect(events).toMatchObject([{ sequence: 1, type: 'run.failed', payload: { errorCode: 'SKILL_CHANGED', failureStage: 'input_validation' } }])
    expect(toPublicRunEvent(events[0]!).payload).toEqual({ errorCode: 'SKILL_CHANGED' })
  })

  it('certifies a missing attachment only when resolving the persisted input references', async () => {
    const f = await createFixture()
    f.prepareTurn({ spaceId: null })
    f.resolveInputReferences.mockRejectedValueOnce(new AttachmentError('ATTACHMENT_NOT_FOUND'))
    const { completion } = await f.createLauncher().launch('run-1')
    await expect(completion).resolves.toMatchObject({ status: 'failed', errorCode: 'ATTACHMENT_NOT_FOUND' })
    expect((await f.eventLog.read('run-1')).map(event => event.payload)).toEqual([{ errorCode: 'ATTACHMENT_NOT_FOUND', failureStage: 'input_validation' }])
  })

  it.each(['untrusted code', 'unrelated skill', 'hook'] as const)('does not certify a planning failure on %s', async (source) => {
    const f = await createFixture()
    f.prepareTurn({ spaceId: null })
    if (source === 'untrusted code')
      f.resolveInputReferences.mockRejectedValueOnce({ code: 'SKILL_CHANGED', failureStage: 'input_validation' })
    if (source === 'unrelated skill')
      f.resolveInputReferences.mockRejectedValueOnce(new SkillError('SKILL_CHANGED'))
    const launcher = f.createLauncher({ beforeRun: async () => {
      throw new SkillError('SKILL_CHANGED')
    } })
    const { completion } = await launcher.launch('run-1')
    await expect(completion).resolves.toMatchObject({ status: 'failed', errorCode: 'SKILL_CHANGED' })
    expect((await f.eventLog.read('run-1')).map(event => event.payload)).toEqual([{ errorCode: 'SKILL_CHANGED' }])
  })

  it('does not mistake an internal abort for a request to stop the run', async () => {
    const f = await createFixture()
    f.prepareTurn({ spaceId: null })
    f.resolveInputReferences.mockRejectedValueOnce(new DOMException('Reader interrupted', 'AbortError'))
    const { completion } = await f.createLauncher().launch('run-1')
    await expect(completion).resolves.toMatchObject({ status: 'failed', errorCode: 'AGENT_RUN_FAILED' })
    expect((await f.eventLog.read('run-1')).map(event => event.type)).toEqual(['run.failed'])
  })

  it('does not let a duplicate launch settle the owner while its input is being checked', async () => {
    const f = await createFixture()
    f.prepareTurn({ spaceId: null })
    const gate = Promise.withResolvers<void>()
    f.resolveInputReferences.mockImplementationOnce(async () => {
      await gate.promise
      throw new SkillError('SKILL_CHANGED')
    })
    const launcher = f.createLauncher()
    const first = launcher.launch('run-1')
    await vi.waitFor(() => expect(f.resolveInputReferences).toHaveBeenCalledOnce())
    const duplicate = await launcher.launch('run-1').catch(error => error)
    const whilePreparing = f.runs.findById('run-1')
    gate.resolve()
    const { completion } = await first
    expect(whilePreparing?.status).toBe('queued')
    expect(duplicate).toMatchObject({ code: 'stale' })
    await expect(completion).resolves.toMatchObject({ status: 'failed', errorCode: 'SKILL_CHANGED' })
    expect((await f.eventLog.read('run-1')).map(event => event.type)).toEqual(['run.failed'])
  })

  it.each(['legacy', 'current'] as const)('launches an unchanged %s Skill reference and rejects later package changes', async (format) => {
    const fixture = await createFixture()
    const directory = join(fixture.root, 'agent', 'skills', 'writer')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), '---\nname: writer\ndescription: Write text\n---\nWrite carefully.')
    const resource = join(directory, 'reference.md')
    await writeFile(resource, 'first version')
    const [materialized] = await fixture.skills.materializeForSpace(null, ['writer'])
    const selectedSkill = format === 'legacy'
      ? { id: materialized!.reference.id, name: 'writer', revision: materialized!.reference.packageRevision! }
      : materialized!.reference
    fixture.prepareTurn({ spaceId: null, selectedSkill })

    const plan = await fixture.planner.resolve('run-1')
    expect(plan.kind).toBe('turn')
    expect(plan.input.session.resources.skillReferences).toContainEqual(expect.objectContaining({
      id: selectedSkill.id,
      revision: materialized!.reference.revision,
    }))
    await writeFile(resource, 'second version')
    await expect(fixture.planner.resolve('run-1')).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    expect(fixture.runs.findById('run-1')?.status).toBe('queued')
  })

  it('rebuilds the executable turn from persisted facts while preserving image references for a text-only model', async () => {
    const fixture = await createFixture({ modelInput: ['text'] })
    fixture.prepareTurn({ spaceId: null })
    let launched: StartBuddyTurnInput | null = null
    const launcher = fixture.createLauncher({
      startTurn(input) {
        launched = input
        return queuedHandle(input.runId, fixture.runs.findById(input.runId)!)
      },
    })

    await expect(launcher.launch('run-1')).resolves.toMatchObject({ runId: 'run-1' })

    expect(launched).toMatchObject({
      serviceTier: 'priority',
      session: {
        branchId: 'branch-1',
        canonicalRoot: fixture.paths.conversationWorkspace('conversation-1'),
        conversationId: 'conversation-1',
        sessionMode: 'interactive',
      },
      thinkingLevel: 'high',
      userInput: {
        attachmentIds: ['attachment-1'],
        images: [{ attachmentId: 'attachment-1', mimeType: 'image/png' }],
        messageId: 'message-1',
        prompt: 'Persisted prompt',
        version: 1,
      },
    })
  })

  it('durably fails a queued run when its Space directory was revoked before launch', async () => {
    const fixture = await createFixture()
    fixture.spaces.create(spaceInput('space-1', fixture.root))
    fixture.prepareTurn({ spaceId: 'space-1' })
    fixture.spaces.delete('space-1', '2026-08-28T00:01:00.000Z', {
      createdAt: '2026-08-28T00:01:00.000Z',
      eventType: 'space.deleted',
      id: 'space-event-1',
      payload: {},
      spaceId: 'space-1',
    })
    const startTurn = vi.fn()
    const launcher = fixture.createLauncher({ startTurn })

    const handle = await launcher.launch('run-1')

    await expect(handle.completion).resolves.toMatchObject({
      errorCode: 'SPACE_UNAVAILABLE',
      status: 'failed',
    })
    expect(startTurn).not.toHaveBeenCalled()
    expect((await fixture.eventLog.read('run-1')).map(event => event.type))
      .toEqual(['run.failed'])
  })

  it('rejects a Space root that resolves to a different directory at launch', async () => {
    const fixture = await createFixture()
    const authorizedRoot = join(fixture.root, 'authorized')
    const replacementRoot = join(fixture.root, 'replacement')
    const grantedPath = join(fixture.root, 'space')
    await Promise.all([
      mkdir(authorizedRoot),
      mkdir(replacementRoot),
    ])
    await symlink(authorizedRoot, grantedPath, 'dir')
    fixture.spaces.create(spaceInput('space-1', grantedPath, authorizedRoot))
    fixture.prepareTurn({ spaceId: 'space-1' })
    await rm(grantedPath)
    await symlink(replacementRoot, grantedPath, 'dir')
    const startTurn = vi.fn()
    const launcher = fixture.createLauncher({ startTurn })

    const handle = await launcher.launch('run-1')

    await expect(handle.completion).resolves.toMatchObject({
      errorCode: 'DIRECTORY_NOT_AUTHORIZED',
      status: 'failed',
    })
    expect(startTurn).not.toHaveBeenCalled()
  })

  it('awaits preparation before the model starts and durably fails a rejected hook while retaining input', async () => {
    const fixture = await createFixture()
    fixture.prepareTurn({ spaceId: null })
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const launcher = fixture.createLauncher({
      beforeRun: async () => {
        entered.resolve()
        await gate.promise
      },
      startTurn: () => { throw new Error('Preparation must succeed before model execution') },
    })
    const pending = launcher.launch('run-1')
    await entered.promise
    expect(fixture.runs.findById('run-1')?.status).toBe('queued')
    expect(await fixture.eventLog.read('run-1')).toEqual([])
    gate.reject(new Error('EXTENSION_PREPARATION_FAILED'))
    const handle = await pending
    await expect(handle.completion).resolves.toMatchObject({ status: 'failed' })
    expect((await fixture.eventLog.read('run-1')).map(event => event.type)).toEqual(['run.failed'])
    expect(fixture.runs.findById('run-1')?.triggeringMessageId).toBe('message-1')
  })

  it('honors a committed cancellation while its execution notification is still pending', async () => {
    const fixture = await createFixture()
    fixture.prepareTurn({ spaceId: null })
    const gate = Promise.withResolvers<void>()
    fixture.resolveInputReferences.mockImplementationOnce(async () => {
      await gate.promise
      return { images: [], documents: [] }
    })
    const launcher = fixture.createLauncher({ startTurn: () => {
      throw new Error('Cancelled run cannot start')
    } })
    const launch = launcher.launch('run-1')
    await vi.waitFor(() => expect(fixture.resolveInputReferences).toHaveBeenCalled())
    createExecutionRepository(fixture.database).requestCancel('run-1', new Date().toISOString())
    gate.resolve()
    const handle = await launch
    await expect(handle.completion).resolves.toMatchObject({ status: 'cancelled', errorCode: 'RUN_CANCELLED' })
    expect((await fixture.eventLog.read('run-1')).map(event => event.type)).toEqual(['run.cancelled'])
  })

  it.each(['resolved', 'rejected'] as const)('cancels an accepted queued run when its launch scope stops during %s planning', async (result) => {
    const fixture = await createFixture()
    fixture.prepareTurn({ spaceId: null })
    const gate = Promise.withResolvers<void>()
    const controller = new AbortController()
    fixture.resolveInputReferences.mockImplementationOnce(async () => {
      await gate.promise
      if (result === 'rejected')
        throw new SkillError('SKILL_CHANGED')
      return { images: [], documents: [] }
    })
    const launcher = fixture.createLauncher({ startTurn: () => {
      throw new Error('Stopped scope must not launch')
    } })
    const launch = launcher.launch('run-1', controller.signal)
    await vi.waitFor(() => expect(fixture.resolveInputReferences).toHaveBeenCalled())
    controller.abort(new Error('Stopping owner'))
    gate.resolve()
    const handle = await launch
    await expect(handle.completion).resolves.toMatchObject({ status: 'cancelled', errorCode: 'RUN_CANCELLED' })
    expect((await fixture.eventLog.read('run-1')).map(event => event.type)).toEqual(['run.cancelled'])
  })
})

async function createFixture(options: { modelInput?: readonly ('text' | 'image')[], selectedSkill?: SkillReference } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-buddy-launcher-')))
  directories.push(root)
  await mkdir(root, { recursive: true })
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  const storage = getStorageIsolation(database)
  const paths = new BuddyDataPaths(root)
  const spaces = createSpaceRepository(database)
  const runs = createRunRepository(database)
  const resolveInputReferences = vi.fn(async () => ({
    images: [{ attachmentId: 'attachment-1', mimeType: 'image/png' }],
    documents: [],
  }))
  const eventLog = createRunEventLog({
    conversationsDirectory: paths.conversationsDirectory,
    database,
  })
  const lifecycle = new RunLifecycleService({ eventLog, repository: runs })
  const skills = new SkillService({
    agentDirectory: join(root, 'agent'),
    paths,
    repository: createSkillRepository(database),
    spaces,
  })
  const blueprints = new BuddySessionBlueprintService({
    conversationGrants: { listActive: () => [] },
    paths,
    skills,
    spaces,
  })
  const definitions = new BuddyDefinitionResolver({ buddies: createBuddyRepository(database), members: createConversationMemberRepository(database), providers: { getDefaultModel: async () => null, executionModels: { getServiceTiers: () => [{ id: 'priority', displayName: 'Priority' }], resolveAvailable: async input => ({ id: input.modelId, provider: input.providerId, api: 'openai-completions', input: options.modelInput ?? ['text', 'image'], contextWindow: 128000, maxTokens: 16384, reasoning: true }) as never } } })
  const executions = createTestExecutionCoordinator({ database, eventLog, lifecycle })
  const planner = new BuddyRunExecutionPlanner({
    definitions,
    attachments: { resolveInputReferences },
    commands: createCommandRequestRepository(database),
    conversations: createConversationRepository(database),
    models: { resolveAvailable: async () => ({ input: options.modelInput ?? ['text', 'image'] }) as never },
    runInputs: createRunInputRepository(database),
    runs,
    sessions: blueprints,
    skills,
  })
  return {
    createLauncher(overrides: {
      startTurn?: (input: StartBuddyTurnInput) => BuddyTurnHandle
      beforeRun?: (runId: string, signal: AbortSignal) => Promise<void>
    } = {}) {
      return new BuddyTurnLauncher({
        assertStorageAvailable: storage.assertAvailable,
        executions,
        planner,
        beforeRun: overrides.beforeRun,
        runner: {
          startCompaction() {
            throw new Error('Unexpected compaction launch')
          },
          startTurn: overrides.startTurn ?? (() => {
            throw new Error('Unexpected turn launch')
          }),
        },
      })
    },
    database,
    eventLog,
    planner,
    resolveInputReferences,
    paths,
    skills,
    prepareTurn({ spaceId, selectedSkill = options.selectedSkill }: { spaceId: string | null, selectedSkill?: SkillReference }) {
      prepareTestTurnRequest(database, {
        attachmentBindings: [],
        branchId: 'branch-1',
        conversationId: 'conversation-1',
        createdAt: '2026-08-28T00:00:00.000Z',
        approvalPolicy: 'policy' as const,
        executionProfile: 'workspace_write',
        model: 'persisted-model',
        modelParameters: { contextWindow: 128_000, maxTokens: 16_384 },
        spaceId,
        provider: 'persisted-provider',
        requestFingerprint: 'request-fingerprint-1',
        requestId: 'request-1',
        runId: 'run-1',
        runInput: {
          attachmentIds: [],
          contextItems: selectedSkill ? [{ kind: 'skill', value: selectedSkill.name, skill: selectedSkill }] : [],
          prompt: 'Persisted prompt',
          reasoning: 'high',
          serviceTier: 'priority',
        },
        title: 'Conversation',
        userMessageContent: { text: 'Original UI input' },
        userMessageId: 'message-1',
      })
      database.prepare(`
        UPDATE run_inputs SET attachment_ids_json = ? WHERE run_id = ?
      `).run(JSON.stringify(['attachment-1']), 'run-1')
    },
    root,
    storage,
    runs,
    spaces,
  }
}

function spaceInput(id: string, root: string, canonicalRoot = root) {
  const createdAt = '2026-08-28T00:00:00.000Z'
  return {
    additionalDirectories: [],
    createdAt,
    id,
    memoryScope: 'space_only' as const,
    name: 'Space',
    primaryDirectory: {
      accessGrantedAt: createdAt,
      canonicalRoot,
      id: `directory-${id}`,
      resourcesTrustedAt: createdAt,
      root,
    },
  }
}

function queuedHandle(
  runId: string,
  run: RunRecord,
): BuddyTurnHandle {
  return { completion: Promise.resolve(run), runId }
}
