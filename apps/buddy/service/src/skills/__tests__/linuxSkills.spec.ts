import type { SkillReference } from '../../../../shared/skills/skillApi'
import type { BuddyRunExecutionPlannerOptions } from '../../agent/execution/BuddyRunExecutionPlanner'
import type { ResolvedInteractiveModelSelection } from '../../providers/resolveInteractiveModelSelection'
import type { LinuxFileTarget, SpaceFileService } from '../../spaces/SpaceFileService'
import type { LinuxSkillFiles } from '../linuxSkillSource'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_BUDDY_SETTINGS } from '../../../../shared/buddies/buddySettings'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { projectBuddyUserContent } from '../../../../shared/conversation/buddyUserContentProjection'
import { BuddyRunExecutionPlanner } from '../../agent/execution/BuddyRunExecutionPlanner'
import { createLinuxFileExtension } from '../../agent/extensions/linuxFileExtension'
import { resolveBuddySessionResources } from '../../agent/resources/BuddySessionResources'
import { createBuddyResourceLoader } from '../../agent/resources/createBuddyResourceLoader'
import { buddyExecutionDefinitionSchema } from '../../buddies/BuddyExecutionDefinition'
import { ChatInputMaterializer } from '../../chat/ChatInputMaterializer'
import { ChatInputPreparation } from '../../chat/ChatInputPreparation'
import { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { openBuddySqliteDatabase } from '../../storage/database'
import { createSkillRepository } from '../../storage/skillRepository'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { MAX_SKILL_BYTES } from '../skillFiles'
import { formatBuddySkillPrompt, SkillService } from '../SkillService'

const user = { uid: 1000, user: 'dev', home: '/home/dev' }
const targets = {
  ssh: { ...user, alias: 'test', identity: 'a'.repeat(64) },
  wsl: { ...user, distributionName: 'Test', distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7' },
}
const documentPath = '.agents/skills/remote/SKILL.md'
const now = '2026-12-11T00:00:00.000Z'

function document(name: string, body: string, manual = false) {
  return `---\nname: ${name}\ndescription: ${name} instructions\ndisable-model-invocation: ${manual}\n---\n${body}`
}

async function fixture(transport: keyof typeof targets) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-linux-skills-')))
  const builtin = join(root, 'builtin')
  const primary = join(root, 'workspace')
  const cwd = process.platform === 'win32' ? '/work/project' : primary
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  let dispose: (() => Promise<void>) | undefined
  onTestFinished(async () => {
    await dispose?.()
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  const spaces = createSpaceRepository(database)
  const workspace = targets[transport]
  const spaceId = `space-${transport}`
  spaces.create({
    id: spaceId,
    name: spaceId,
    memoryScope: 'space_only',
    createdAt: now,
    ...transport === 'ssh' ? { ssh: targets.ssh } : { wsl: targets.wsl },
    primaryDirectory: { id: 'primary', accessGrantedAt: now, resourcesTrustedAt: now, root: cwd, canonicalRoot: cwd },
    additionalDirectories: [{ id: 'extra', accessGrantedAt: now, root: '/other', canonicalRoot: '/other' }],
  })
  const space = spaces.findById(spaceId)!
  const remote = new Map([[documentPath, document('remote', 'Linux project instructions')]])
  const requests: LinuxFileTarget[] = []
  const files: LinuxSkillFiles = {
    async searchLinuxFiles(target) {
      requests.push(target)
      if (target.path === '.pi/skills')
        throw new Error('FILE_NOT_FOUND')
      return { entries: ['remote/SKILL.md', 'remote/assets/SKILL.md', '../untrusted/SKILL.md', '/extra/SKILL.md', 'bad\\escape/SKILL.md'], truncated: false }
    },
    async readLinuxBytes(target, maximum) {
      requests.push(target)
      expect(maximum).toBe(MAX_SKILL_BYTES)
      const content = remote.get(target.path)
      if (!content)
        throw new Error('FILE_NOT_FOUND')
      return Buffer.from(content)
    },
    async list(input) {
      requests.push(input as LinuxFileTarget)
      return { entries: [{ kind: 'file', name: 'example.md', path: `${input.path}/example.md`, unavailable: false }], nextCursor: null }
    },
    async read(input) {
      requests.push(input as LinuxFileTarget)
      return { kind: 'text', sizeBytes: 6, text: 'remote', imageUrl: null }
    },
  }
  const service = new SkillService({ agentDirectory: join(root, 'agent'), builtinSkillsDirectories: [builtin], files, repository: createSkillRepository(database), spaces, paths: new BuddyDataPaths(join(root, 'data')) })
  dispose = () => service.dispose()
  const write = async (directory: string, content: string) => {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), content)
  }
  await write(join(primary, '.agents', 'skills', 'remote'), document('remote', 'Core project must stay private'))
  await write(join(primary, '.pi', 'skills', 'local'), document('local', 'Never discover the Core project'))
  await write(join(builtin, 'plain'), document('plain', 'Portable application instructions'))
  await write(join(builtin, 'remote'), document('remote', 'Lower priority application instructions'))
  await write(join(builtin, 'bundle'), document('bundle', 'Requires a local script'))
  await writeFile(join(builtin, 'bundle', 'script.sh'), 'exit 1')
  await write(join(root, 'agent', 'skills', 'external'), document('external', 'Unmanaged local workflow'))
  const source = join(root, 'source', 'user')
  await write(source, document('user', 'Explicitly installed instructions', true))
  const preview = await service.preview({ spaceId, source: { kind: 'directory', location: source } })
  await service.install({ previewId: preview.id, candidateIds: preview.candidates.map(candidate => candidate.id) })
  const session = new LinuxSessionWorkspace(space, files as SpaceFileService)
  const settings = (requiredSkills: string[] = []) => buddyExecutionDefinitionSchema.parse({ version: 1, id: 'actor', kind: 'actor', revision: 1, settings: { ...DEFAULT_BUDDY_SETTINGS, requiredSkills }, model: { providerId: 'provider', modelId: 'model', reasoning: null, serviceTier: null }, modelSource: 'definition' })
  const resources = (required: string[] = []) => resolveBuddySessionResources({
    actor: settings(required),
    linux: session.environment,
    primaryDirectory: space.primaryDirectory,
    additionalDirectories: space.additionalDirectories,
    cwd,
    canonicalRoot: root,
    loadDirectoryContext: true,
    loadContext: async () => ({ agentsFiles: [], diagnostics: [] }),
    spaceId,
    skills: service,
  })
  return { spaceId, space, spaces, service, session, settings, resources, builtin, root, cwd, files, requests, workspace, remote }
}

describe('linux Skills', () => {
  it.each(['ssh', 'wsl'] as const)('keeps Core instructions pathless and discovers only trusted project files on %s', async (transport) => {
    const f = await fixture(transport)
    const resolution = await f.service.loadForSpace(f.spaceId)
    const find = (name: string) => resolution.references.find(reference => reference.name === name)!
    expect(resolution.references.map(skill => skill.name).sort()).toEqual(['plain', 'remote', 'user'])
    expect(resolution.paths).toEqual([posix.join(f.cwd, documentPath)])
    expect(resolution.readRoots).toEqual([])
    expect(JSON.stringify(resolution)).not.toContain(f.builtin)
    const [project, installed] = await f.service.materializeForSpace(f.spaceId, [find('remote'), find('user')])
    expect(project).toMatchObject({ body: 'Linux project instructions', filePath: posix.join(f.cwd, documentPath) })
    expect(formatBuddySkillPrompt(project!)).toContain(`References are relative to ${posix.join(f.cwd, '.agents/skills/remote')}.`)
    expect(installed).toMatchObject({ body: 'Explicitly installed instructions', filePath: null, baseDirectory: null })
    expect(formatBuddySkillPrompt(installed!)).not.toContain('location=')
    expect(JSON.stringify(installed)).not.toContain(f.root)
    const resources = await f.resources([find('plain').id])
    expect(resources.actorPrompt).toContain('Portable application instructions')
    expect(resources.actorPrompt).not.toContain(f.root)
    expect(resources.actorPrompt).not.toContain('Explicitly installed instructions')
    expect(resources.skillReadRoots).toEqual([])
    expect(resources.skillRevision).toBe(resolution.revision)
    const loader = await createBuddyResourceLoader({ linux: f.session.environment, agentDir: join(f.root, 'agent'), cwd: f.root, approvedSkills: resources.approvedSkills, executionProfile: 'read_only', approvalPolicy: 'policy', boundedContextFiles: [], directoryContext: resources.directoryContext, inProcessExtensions: [createLinuxFileExtension(f.session)] })
    expect(loader.getSkills().skills).toMatchObject([{ name: 'remote', filePath: posix.join(f.cwd, documentPath), sourceInfo: { scope: 'project' } }])
    expect((await f.service.get(f.spaceId, find('remote').id)).body).toBe('Linux project instructions')
    expect((await f.service.listFiles({ spaceId: f.spaceId, id: find('remote').id, path: 'references' })).entries[0]?.path).toBe('references/example.md')
    expect((await f.service.readFile({ spaceId: f.spaceId, id: find('remote').id, path: 'references/example.md' })).text).toBe('remote')
    await expect(f.service.readFile({ spaceId: f.spaceId, id: find('remote').id, path: '../private.txt' })).rejects.toMatchObject({ code: 'SKILL_INVALID' })
    await expect(f.service.locateFile({ spaceId: f.spaceId, id: find('remote').id, path: 'SKILL.md' })).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    for (const request of f.requests) {
      expect(request).toMatchObject({ spaceId: f.spaceId, revision: f.space.primaryDirectory!.revision, directoryId: 'primary', expected: { workspace: f.workspace, root: f.cwd, binding: f.session.binding } })
      expect(['.pi/skills', '.agents/skills', documentPath, '.agents/skills/remote/references', '.agents/skills/remote/references/example.md']).toContain(request.path)
    }
  })

  it('rejects stale documents, changed targets, disabled and non-portable Skills without fallback to the Core project', async () => {
    const f = await fixture('ssh')
    const catalog = await f.service.list(f.spaceId, true)
    const installed = catalog.skills.find(skill => skill.name === 'user')!
    const current = (await f.service.loadForSpace(f.spaceId)).references.find(skill => skill.name === 'remote')!
    f.remote.set(documentPath, document('remote', 'Modified Linux instructions'))
    await expect(f.service.materializeForSpace(f.spaceId, [current])).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    await expect(f.service.materializeForSpace(f.spaceId, ['remote'], targets.wsl)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    await expect(f.service.materializeForSpace(f.spaceId, ['bundle'])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    await expect(f.service.materializeForSpace(f.spaceId, ['external'])).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
    await f.service.setEnabled({ spaceId: f.spaceId, id: installed.id, enabled: false, revision: installed.managementRevision! })
    await expect(f.service.materializeForSpace(f.spaceId, [{ requiredId: installed.id }])).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    expect((await f.service.materializeForSpace(null, ['bundle']))[0]?.filePath).toBe(join(f.builtin, 'bundle', 'SKILL.md'))
    f.remote.delete(documentPath)
    await expect(f.service.materializeForSpace(f.spaceId, ['remote'])).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
  })

  it('does not forward an embedded Core package path even in a single-file skill', async () => {
    const f = await fixture('ssh')
    const path = join(f.builtin, 'plain', 'SKILL.md')
    await writeFile(path, document('plain', `Open ${path} before continuing.`))
    await f.service.list(f.spaceId, true, true)
    await expect(f.service.materializeForSpace(f.spaceId, ['plain'])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    expect((await f.service.materializeForSpace(null, ['plain']))[0]?.body).toContain(path)
  })

  it('does not substitute a same-name Core skill when project discovery fails or exceeds its bound', async () => {
    const f = await fixture('ssh')
    const before = await f.service.loadForSpace(f.spaceId)
    const remote = before.references.find(skill => skill.name === 'remote')!
    f.files.searchLinuxFiles = async () => {
      throw new Error('SSH_DISABLED')
    }
    const unavailable = await f.resources()
    expect(unavailable.approvedSkills).toEqual([])
    await expect(f.service.materializeForSpace(f.spaceId, [remote])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    await expect(f.service.materializeForSpace(f.spaceId, ['remote'])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    f.files.searchLinuxFiles = async () => ({ entries: [], truncated: true })
    await expect(f.service.materializeForSpace(f.spaceId, [remote])).rejects.toMatchObject({ code: 'SKILL_TOO_LARGE' })
  })

  it('discards a successful target read when directory authorization changes in flight', async () => {
    const f = await fixture('wsl')
    const remote = (await f.service.loadForSpace(f.spaceId)).references.find(skill => skill.name === 'remote')!
    const originalRead = f.files.readLinuxBytes
    f.files.readLinuxBytes = async (...args) => {
      const bytes = await originalRead(...args)
      f.spaces.update({ ...f.space, additionalDirectories: [], event: { id: 'revoke-extra', spaceId: f.spaceId, eventType: 'space.config.updated', createdAt: now, payload: {} } })
      return bytes
    }
    await expect(f.service.materializeForSpace(f.spaceId, [remote])).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    f.files.readLinuxBytes = originalRead
    await expect(prepare(f, [], remote)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
  })

  it('checks required and explicit inputs before accepting a turn and rechecks the frozen Linux prompt at launch', async () => {
    const f = await fixture('wsl')
    const catalog = await f.service.list(f.spaceId, true)
    const find = (name: string) => catalog.skills.find(skill => skill.name === name)!
    const selected = find('user')
    const ref = { id: selected.id, name: selected.name, revision: selected.referenceRevision! }
    await expect(prepare(f, [find('bundle').id], ref)).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    await expect(prepare(f, [], { ...ref, revision: 'stale' })).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    const required = [find('plain').id]
    const { prepared } = await prepare(f, required, ref)
    expect(prepared.runInput.prompt).toContain('Explicitly installed instructions')
    expect(prepared.runInput.prompt).not.toContain(f.root)
    expect(prepared.runInput.contextItems).toMatchObject([{ kind: 'skill', skill: ref }])
    const run = { actorSnapshot: prepared.actorSnapshot, status: 'queued', id: prepared.runId, conversationId: 'conversation', triggeringMessageId: prepared.userMessageId }
    const options = {
      runs: { findById: () => run },
      definitions: { resolveSnapshotIdentity: () => run.actorSnapshot },
      conversations: { findById: () => ({ spaceId: f.spaceId, deletedAt: null }) },
      sessions: { createForConversation: async () => ({ linuxWorkspace: f.session, resources: await f.resources(required) }) },
      skills: f.service,
      runInputs: { findByRunId: () => prepared.runInput },
      attachments: { resolveInputReferences: async () => ({ images: [], documents: [] }) },
      models: { resolveAvailable: async () => ({}) },
    } as unknown as BuddyRunExecutionPlannerOptions
    const planner = new BuddyRunExecutionPlanner(options)
    await expect(planner.resolve(run.id)).resolves.toMatchObject({ kind: 'turn', input: { userInput: { prompt: prepared.runInput.prompt } } })
    prepared.runInput.prompt = `<skill name="user" location="${selected.filePath}">Explicitly installed instructions</skill>`
    await expect(planner.resolve(run.id)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
  })
})

async function prepare(f: Awaited<ReturnType<typeof fixture>>, required: string[], skill: SkillReference) {
  const content = { ...createBuddyUserContent(), body: [{ type: 'paragraph' as const, content: [{ type: 'prompt_directive' as const, directive: 'skill' as const, value: skill.name, skill }] }] }
  const selection: ResolvedInteractiveModelSelection = { providerId: 'provider', modelId: 'model', reasoning: null, serviceTier: null, api: 'test', contextWindow: 128_000, maxTokens: 16_384, input: ['text'], fileInputMimeTypes: [] }
  const unexpected = (): never => {
    throw new Error('Unexpected input dependency')
  }
  const materials = new ChatInputMaterializer({
    skills: f.service,
    definitions: { validateActors: () => [] },
    inputValidation: { validate: async () => {} },
    providers: { getDefaultModel: unexpected, executionModels: { resolveAvailable: unexpected, getServiceTiers: unexpected } },
    runInputs: { findByRunId: unexpected },
    attachments: {
      getInputMetadata: unexpected,
      preparePrompt: async (_ids, _text, _conversationId, _draftId, composer) => ({ records: [], imageReferences: [], documentReferences: [], prompt: projectBuddyUserContent(content, unexpected, composer!.resolveDirective!).prompt }),
    },
  })
  const receipt = { commit: async () => {}, rollback: async () => {}, retain: async () => {} }
  const preparation = new ChatInputPreparation({
    definitions: { resolve: async () => ({ definition: f.settings(required), selection, memberModelSelection: null }), validateActors: () => [] },
    resources: { resolveInput: async () => ({ ...receipt, inputs: [], validate: () => {} }) },
    attachments: { prepareMessageAttachments: async () => ({ ...receipt, bindings: [] }) },
    materials,
  })
  return preparation.prepare({
    draft: {
      draftId: 'draft',
      content,
      modelSelection: null,
      revision: 1,
      updatedAt: now,
      commit: { draftId: 'draft', expectedRevision: 1 },
      legacyResourceDraftId: undefined,
      scope: { kind: 'space', spaceId: f.spaceId },
      executionConfig: { approvalPolicy: 'policy', executionProfile: 'read_only' },
    },
    space: f.space,
    buddyId: 'actor',
    actorIds: [],
    conversationId: 'conversation',
    existingConversationId: null,
    branchId: 'branch',
    sessionReferences: [],
  }, fields => fields)
}
