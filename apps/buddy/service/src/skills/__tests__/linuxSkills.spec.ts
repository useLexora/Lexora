import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { BuddySettings } from '../../../../shared/buddies/buddySettings'
import type { ExtensionSkillDescriptor } from '../../../../shared/extensions/extensionSkills'
import type { SkillReference } from '../../../../shared/skills/skillApi'
import type { BuddyRunExecutionPlannerOptions } from '../../agent/execution/BuddyRunExecutionPlanner'
import type { ResolvedInteractiveModelSelection } from '../../providers/resolveInteractiveModelSelection'
import type { LinuxFileTarget, SpaceFileService } from '../../spaces/SpaceFileService'
import type { DesktopSkillReference } from '../desktopSkill'
import type { LinuxSkillFiles } from '../linuxSkillSource'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as nativeFiles from '../../../../platform/filesystem/nativeBoundedFile'
import { DEFAULT_BUDDY_SETTINGS } from '../../../../shared/buddies/buddySettings'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { projectBuddyUserContent } from '../../../../shared/conversation/buddyUserContentProjection'
import { Emitter } from '../../../../shared/events/Emitter'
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
import { createDesktopSkillCapability, DESKTOP_SKILL_TOOL_NAME } from '../desktopSkillCapability'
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
    async linuxProjectResources(target) {
      return {
        async index(path) {
          requests.push({ ...target, path })
          return { entries: path === '.pi/skills' ? [] : ['remote/SKILL.md', 'remote/assets/SKILL.md', '../untrusted/SKILL.md', '/extra/SKILL.md', 'bad\\escape/SKILL.md'], truncated: false }
        },
        async read(paths, maximum) {
          return Promise.all(paths.map(async path => files.readLinuxBytes({ ...target, path }, maximum).then(bytes => ({ bytes, version: 'fixture' }), () => 'missing' as const)))
        },
      }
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
  const plugins: ExtensionSkillDescriptor[] = []
  const changed = new Emitter<void>(() => {})
  onTestFinished(() => changed.dispose())
  const service = new SkillService({ agentDirectory: join(root, 'agent'), builtinSkillsDirectories: [builtin], files, repository: createSkillRepository(database), spaces, paths: new BuddyDataPaths(join(root, 'data')), pluginSkills: { list: async () => plugins, onDidChange: changed.event } })
  dispose = () => service.dispose()
  const write = async (directory: string, content: string) => {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), content)
  }
  await write(join(primary, '.agents', 'skills', 'remote'), document('remote', 'Core project must stay private'))
  await write(join(primary, '.pi', 'skills', 'local'), document('local', 'Never discover the Core project'))
  await write(join(builtin, 'plain'), document('plain', 'Portable application instructions'))
  await write(join(builtin, 'remote'), document('remote', 'Lower priority application instructions'))
  await write(join(builtin, 'bundle'), document('bundle', 'Read references/guide.md before using the desktop script.'))
  await mkdir(join(builtin, 'bundle', 'references'))
  await writeFile(join(builtin, 'bundle', 'references', 'guide.md'), 'Bundled guide')
  await writeFile(join(builtin, 'bundle', 'script.sh'), 'exit 1')
  await write(join(root, 'agent', 'skills', 'external'), document('external', 'Unmanaged local workflow'))
  const source = join(root, 'source', 'user')
  await write(source, document('user', 'Explicitly installed instructions', true))
  await writeFile(join(source, 'notes.md'), 'Space-only supporting text')
  const preview = await service.preview({ spaceId, source: { kind: 'directory', location: source } })
  await service.install({ previewId: preview.id, candidateIds: preview.candidates.map(candidate => candidate.id) })
  const session = new LinuxSessionWorkspace(space, files as SpaceFileService)
  const settings = (requiredSkills: string[] = []) => buddyExecutionDefinitionSchema.parse({ version: 1, id: 'actor', kind: 'actor', revision: 1, settings: { ...DEFAULT_BUDDY_SETTINGS, requiredSkills }, model: { providerId: 'provider', modelId: 'model', reasoning: null, serviceTier: null }, modelSource: 'definition' })
  const resources = (required: string[] = [], overrides: Partial<Pick<BuddySettings, 'skills' | 'tools'>> = {}, contextMode: 'execution' | 'compaction' = 'execution') => resolveBuddySessionResources({
    actor: { ...settings(required), settings: { ...settings(required).settings, ...overrides } },
    contextMode,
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
  return { spaceId, space, spaces, service, session, settings, resources, builtin, root, cwd, files, requests, workspace, remote, plugins }
}

async function desktopTool(desktopSkills: readonly DesktopSkillReference[]) {
  const controller = new AbortController()
  let run: { runId: string, signal: AbortSignal } | null = { runId: 'run', signal: controller.signal }
  const capability = createDesktopSkillCapability({ desktopSkills, getRunContext: () => run })
  let tool: ToolDefinition | undefined
  await capability.extension.factory({
    registerTool(value: ToolDefinition) { tool = value },
    on() {},
  } as never)
  const classify = (input: Record<string, unknown>) => capability.classify({ type: 'tool_call', toolName: DESKTOP_SKILL_TOOL_NAME, toolCallId: 'call', input }, controller.signal)
  const read = async (input: Record<string, unknown>) => {
    const result = await tool!.execute('call', input as never, undefined, undefined, {} as never)
    const content = result.content[0]!
    if (content.type !== 'text')
      throw new Error('Expected text only')
    return JSON.parse(content.text) as { ok: boolean, text?: string, nextOffset?: number | null, code?: string }
  }
  return {
    description: tool!.description,
    classify,
    read,
    controller,
    release() { run = null },
  }
}

describe('desktop Skill reads from Linux', () => {
  it.each(['wsl', 'ssh'] as const)('uses an approved identity, never a host path or target file bridge on %s', async (transport) => {
    const f = await fixture(transport)
    const resources = await f.resources()
    expect(resources.desktopSkills?.map(skill => skill.name).sort()).toEqual(['bundle', 'plain'])
    const tool = await desktopTool(resources.desktopSkills!)
    const skillId = resources.desktopSkills!.find(skill => skill.name === 'bundle')!.id
    expect(tool.description).toContain('bundle instructions')
    expect(tool.description).not.toContain('Bundled guide')
    expect(tool.description).not.toContain(f.builtin)
    expect(tool.description).not.toContain('user instructions')
    expect(tool.description).not.toContain('remote instructions')
    expect(tool.description).not.toContain('external')
    expect(tool.classify({ skillId })).toEqual({ access: 'read', paths: [] })
    const requestCount = f.requests.length
    expect(await tool.read({ skillId })).toMatchObject({ ok: true, text: 'Read references/guide.md before using the desktop script.' })
    expect(await tool.read({ skillId, path: 'references/guide.md' })).toMatchObject({ ok: true, text: 'Bundled guide' })
    expect(await tool.read({ skillId, path: 'script.sh' })).toMatchObject({ ok: true, text: 'exit 1' })
    expect(f.requests).toHaveLength(requestCount)
    expect(resources.skillReadRoots).toEqual([])
    expect((await f.service.loadForSpace(null)).desktopSkills).toBeUndefined()
    const current = resources.availableSkillReferences!
    for (const id of ['bundle', 'unknown', ...current.filter(skill => ['remote', 'user'].includes(skill.name)).map(skill => skill.id)]) {
      expect(tool.classify({ skillId: id })).toMatchObject({ blocked: true })
      expect(await tool.read({ skillId: id })).toMatchObject({ ok: false })
    }
    const [materialized] = await f.service.materializeForSpace(f.spaceId, ['bundle'])
    const prompt = formatBuddySkillPrompt(materialized!)
    expect(prompt).toContain('Desktop Core instructions only')
    expect(prompt).toContain('without separate user authorization')
    expect(prompt).not.toContain(f.builtin)
    expect(prompt).not.toContain('exit 1')
    expect(prompt).not.toContain('Bundled guide')
    const pending = tool.read({ skillId })
    tool.release()
    expect(await pending).toMatchObject({ ok: false, code: 'SKILL_CHANGED' })
  })

  it('honors both role scopes, manual invocations and compaction', async () => {
    const f = await fixture('ssh')
    const available = (await f.resources()).availableSkillReferences!
    const find = (name: string) => available.find(item => item.name === name)!.id
    const skills = { mode: 'selected' as const, ids: [find('bundle'), find('user')] }
    const tools = { mode: 'selected' as const, ids: [JSON.stringify(['builtin', 'skills', 'lexora_skill_read'])] }
    const scoped = await f.resources([], { skills, tools })
    expect(scoped.desktopSkills?.map(item => item.name)).toEqual(['bundle'])
    expect(scoped.approvedSkills).toEqual([])
    const required = await f.resources([find('user')], { skills, tools })
    expect(required.actorPrompt).toContain('Explicitly installed instructions')
    const tool = await desktopTool(required.desktopSkills!)
    expect(await tool.read({ skillId: find('user'), path: 'notes.md' })).toMatchObject({ ok: true, text: 'Space-only supporting text' })
    expect(await tool.read({ skillId: find('plain') })).toMatchObject({ ok: false })
    expect((await f.resources([], { tools: { mode: 'selected', ids: [JSON.stringify(['builtin', 'core', 'read'])] } })).desktopSkills ?? []).toEqual([])
    expect((await f.resources([], { tools: { mode: 'none' } })).desktopSkills ?? []).toEqual([])
    expect((await f.resources([], { skills: { mode: 'none' } })).desktopSkills ?? []).toEqual([])
    expect((await f.resources([], {}, 'compaction')).desktopSkills ?? []).toEqual([])
    await expect(f.resources([find('plain')], { skills, tools })).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
  })

  it('rejects invalid package paths, sensitive files, binary data, large output and host references', async () => {
    const f = await fixture('wsl')
    const bundle = join(f.builtin, 'bundle')
    await writeFile(join(bundle, '.env'), 'private')
    await writeFile(join(bundle, 'key.pem'), 'private')
    await writeFile(join(bundle, 'binary'), Buffer.from([0, 255, 8]))
    await writeFile(join(bundle, 'document.pdf'), '%PDF-1.7\n')
    await writeFile(join(bundle, 'oversized.txt'), 'a'.repeat(MAX_SKILL_BYTES + 1))
    await writeFile(join(bundle, 'unsafe.md'), `Open ${bundle}`)
    await writeFile(join(bundle, 'long.txt'), `${'a'.repeat(15999)}🙂tail`)
    const resources = await f.resources()
    const tool = await desktopTool(resources.desktopSkills!)
    const skillId = resources.desktopSkills!.find(skill => skill.name === 'bundle')!.id
    for (const path of ['', '..', '../plain/SKILL.md', 'a/../b', 'a//b', './x', 'a/', '/etc/passwd', 'a\0b', 'C:/file', 'C:\\file', 'x:y', 'a/NUL.md', '.git/config', '.env', 'nested/.ssh/id_ed25519', 'auth.json', 'key.pem']) {
      expect(tool.classify({ skillId, path }), path).toMatchObject({ blocked: true })
      expect(await tool.read({ skillId, path })).toMatchObject({ ok: false })
    }
    for (const path of ['binary', 'document.pdf', 'oversized.txt', 'unsafe.md', 'missing.md']) {
      const result = await tool.read({ skillId, path })
      expect(result, path).toMatchObject({ ok: false })
      expect(JSON.stringify(result)).not.toContain(f.root)
    }
    const page = await tool.read({ skillId, path: 'long.txt' })
    expect(page.nextOffset).toBe(15999)
    expect(await tool.read({ skillId, path: 'long.txt', offset: page.nextOffset })).toMatchObject({ ok: true, text: '🙂tail', nextOffset: null })
    expect(await tool.read({ skillId, path: 'script.sh', execute: true })).toMatchObject({ ok: false })
    tool.controller.abort()
    expect(await tool.read({ skillId })).toMatchObject({ ok: false, code: 'SKILL_READ_CANCELLED' })
  })

  it.each(['link', 'symlink'] as const)('never follows a supporting file replaced by a %s', async (kind) => {
    const f = await fixture('ssh')
    const resources = await f.resources()
    const tool = await desktopTool(resources.desktopSkills!)
    const skillId = resources.desktopSkills!.find(skill => skill.name === 'bundle')!.id
    const outside = join(f.root, 'outside.md')
    const path = join(f.builtin, 'bundle', 'references', 'guide.md')
    await writeFile(outside, 'Not part of the package')
    await rm(path)
    await (kind === 'link' ? link : symlink)(outside, path)
    expect(await tool.read({ skillId, path: 'references/guide.md' })).toMatchObject({ ok: false })
  })

  it('rechecks installation, package and Space binding before returning a read', async () => {
    const f = await fixture('ssh')
    const skill = (await f.service.list(f.spaceId, true)).skills.find(item => item.name === 'user')!
    const tool = await desktopTool((await f.resources([skill.id])).desktopSkills!)
    const query = { skillId: skill.id, path: 'notes.md' }
    expect(await tool.read(query)).toMatchObject({ ok: true })
    const original = nativeFiles.readNativeBoundedFile
    const spy = vi.spyOn(nativeFiles, 'readNativeBoundedFile').mockImplementation(async (...args) => {
      const bytes = await original(...args)
      if (args[1] === join(dirname(skill.filePath), 'notes.md'))
        f.spaces.update({ ...f.space, additionalDirectories: [], event: { id: 'revoke-extra', spaceId: f.spaceId, eventType: 'space.config.updated', createdAt: now, payload: {} } })
      return bytes
    })
    try {
      expect(await tool.read(query)).toMatchObject({ ok: false, code: 'SKILL_CHANGED' })
    }
    finally { spy.mockRestore() }
    expect(await tool.read(query)).toMatchObject({ ok: false })
    const rebound = await desktopTool((await f.resources([skill.id])).desktopSkills!)
    expect(await rebound.read(query)).toMatchObject({ ok: true })
    await writeFile(join(dirname(skill.filePath), 'notes.md'), 'Unapproved rewrite')
    expect(await rebound.read(query)).toMatchObject({ ok: false, code: 'SKILL_CHANGED' })
    await writeFile(join(dirname(skill.filePath), 'notes.md'), 'Space-only supporting text')
    await f.service.setEnabled({ spaceId: f.spaceId, id: skill.id, enabled: false, revision: skill.managementRevision! })
    expect(await rebound.read(query)).toMatchObject({ ok: false })
  })

  it('binds global and Space installations by ID and does not fall back when a higher priority copy is disabled', async () => {
    const f = await fixture('wsl')
    const source = join(f.root, 'global', 'user')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'SKILL.md'), document('user', 'Global instructions'))
    await writeFile(join(source, 'notes.md'), 'Global supporting text')
    const preview = await f.service.preview({ spaceId: null, source: { kind: 'directory', location: source } })
    await f.service.install({ previewId: preview.id, candidateIds: preview.candidates.map(item => item.id) })
    const spaceId = 'second-space'
    f.spaces.create({
      id: spaceId,
      name: spaceId,
      memoryScope: 'space_only',
      createdAt: now,
      wsl: targets.wsl,
      primaryDirectory: { id: 'second-root', accessGrantedAt: now, resourcesTrustedAt: now, root: '/work/second', canonicalRoot: '/work/second' },
      additionalDirectories: [],
    })
    const local = (await f.service.loadForSpace(f.spaceId)).desktopSkills!.find(skill => skill.name === 'user')!
    const global = (await f.service.loadForSpace(spaceId)).desktopSkills!.find(skill => skill.name === 'user')!
    expect(local.owner).toBe('space')
    expect(global.owner).toBe('global')
    expect(local.id).not.toBe(global.id)
    const signal = new AbortController().signal
    expect(await local.read('notes.md', signal)).toBe('Space-only supporting text')
    expect(await global.read('notes.md', signal)).toBe('Global supporting text')
    await expect(f.service.materializeForSpace(spaceId, [{ requiredId: local.id }])).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
    await expect(f.service.materializeForSpace(f.spaceId, [{ requiredId: global.id }])).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    const listing = await f.service.list(f.spaceId, true)
    const current = listing.skills.find(item => item.id === local.id)!
    await f.service.setEnabled({ spaceId: f.spaceId, id: local.id, enabled: false, revision: current.managementRevision! })
    expect((await f.service.loadForSpace(f.spaceId)).desktopSkills!.some(skill => skill.name === 'user')).toBe(false)
    await expect(local.read('notes.md', signal)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    expect(await global.read('notes.md', signal)).toBe('Global supporting text')
  })

  it('pins the first approved bundle revision across resource reads', async () => {
    const f = await fixture('wsl')
    const bundle = (await f.resources()).desktopSkills!.find(item => item.name === 'bundle')!
    const signal = new AbortController().signal
    expect(await bundle.read('references/guide.md', signal)).toBe('Bundled guide')
    await writeFile(join(f.builtin, 'bundle', 'references', 'guide.md'), 'Replacement guide')
    await expect(bundle.read('references/guide.md', signal)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
  })

  it('keeps plugin owners distinct, honors project priority and revalidates plugin identity without an event', async () => {
    const f = await fixture('ssh')
    for (const owner of ['first.demo', 'second.demo']) {
      const root = join(f.root, owner)
      const files = { 'skills/check/SKILL.md': document('check', 'See notes.md'), 'skills/check/notes.md': `${owner} reference` }
      await mkdir(join(root, 'skills/check'), { recursive: true })
      for (const [path, content] of Object.entries(files))
        await writeFile(join(root, path), content)
      f.plugins.push({ extensionId: owner, extensionName: 'Demo', root, revision: '1', enabled: true, skills: [{ id: `${owner}.check`, path: 'skills/check/SKILL.md' }], hashes: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, createHash('sha256').update(content).digest('hex')])) })
    }
    const resources = await f.resources()
    const plugins = resources.desktopSkills!.filter(skill => skill.name === 'demo:check')
    expect(plugins).toHaveLength(2)
    expect(new Set(plugins.map(skill => skill.id)).size).toBe(2)
    expect(plugins.map(skill => skill.owner)).toEqual(['plugin:first.demo', 'plugin:second.demo'])
    const tool = await desktopTool(resources.desktopSkills!)
    await expect(f.service.materializeForSpace(f.spaceId, ['demo:check'])).rejects.toMatchObject({ code: 'SKILL_NAME_COLLISION' })
    const query = (index: number) => ({ skillId: plugins[index]!.id, path: 'notes.md' })
    expect(await tool.read(query(0))).toMatchObject({ ok: true, text: 'first.demo reference' })
    expect(await tool.read(query(1))).toMatchObject({ ok: true, text: 'second.demo reference' })
    f.plugins[0] = { ...f.plugins[0]!, enabled: false }
    expect(await tool.read(query(0))).toMatchObject({ ok: false })
    expect(await tool.read(query(1))).toMatchObject({ ok: true })
    f.remote.set(documentPath, document('demo:check', 'Use the project version'))
    const project = await f.resources()
    expect(project.approvedSkills.map(item => item.name)).toEqual(['demo:check'])
    expect(project.desktopSkills!.filter(skill => skill.name === 'demo:check')).toHaveLength(0)
    expect(await tool.read(query(1))).toMatchObject({ ok: false })
  })
})

describe('linux Skills', () => {
  it.each(['ssh', 'wsl'] as const)('keeps Core instructions pathless and discovers only trusted project files on %s', async (transport) => {
    const f = await fixture(transport)
    const resolution = await f.service.loadForSpace(f.spaceId)
    const find = (name: string) => resolution.references.find(reference => reference.name === name)!
    expect(resolution.references.map(skill => skill.name).sort()).toEqual(['bundle', 'plain', 'remote', 'user'])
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

  it('rejects stale documents, changed targets, disabled and unmanaged Skills without fallback to the Core project', async () => {
    const f = await fixture('ssh')
    const catalog = await f.service.list(f.spaceId, true)
    const installed = catalog.skills.find(skill => skill.name === 'user')!
    const current = (await f.service.loadForSpace(f.spaceId)).references.find(skill => skill.name === 'remote')!
    f.remote.set(documentPath, document('remote', 'Modified Linux instructions'))
    await expect(f.service.materializeForSpace(f.spaceId, [current])).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    await expect(f.service.materializeForSpace(f.spaceId, ['remote'], targets.wsl)).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
    expect((await f.service.materializeForSpace(f.spaceId, ['bundle']))[0]).toMatchObject({ filePath: null, baseDirectory: null })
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
    const resources = f.files.linuxProjectResources
    f.files.linuxProjectResources = async () => {
      throw new Error('SSH_DISABLED')
    }
    const unavailable = await f.resources()
    expect(unavailable.approvedSkills).toEqual([])
    expect(unavailable.desktopSkills ?? []).toEqual([])
    await expect(f.service.materializeForSpace(f.spaceId, [remote])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    await expect(f.service.materializeForSpace(f.spaceId, ['remote'])).rejects.toMatchObject({ code: 'SKILL_SOURCE_UNAVAILABLE' })
    f.files.linuxProjectResources = async input => ({ ...await resources(input), index: async () => ({ entries: [], truncated: true }) })
    await expect(f.service.materializeForSpace(f.spaceId, [remote])).rejects.toMatchObject({ code: 'SKILL_TOO_LARGE' })
    f.files.linuxProjectResources = async input => ({ ...await resources(input), index: async () => ({ entries: [], truncated: false }) })
    const emptyProject = await f.resources()
    expect(emptyProject.desktopSkills?.some(skill => skill.name === 'remote')).toBe(true)
    expect(emptyProject.revision).not.toBe(unavailable.revision)
    expect(emptyProject.skillRevision).not.toBe(unavailable.skillRevision)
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
    expect((await prepare(f, [find('bundle').id], ref)).prepared.runInput.prompt).not.toContain(f.root)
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
    const plan = await planner.resolve(run.id)
    expect(plan).toMatchObject({ kind: 'turn', input: { userInput: { prompt: prepared.runInput.prompt } } })
    const activated = plan.input.session.resources
    expect(activated.revision).not.toBe((await f.resources(required)).revision)
    expect(prepared.runInput.prompt).toContain(selected.id)
    const tool = await desktopTool(activated.desktopSkills!)
    expect(tool.description).not.toContain('user instructions')
    expect(await tool.read({ skillId: selected.id, path: 'notes.md' })).toMatchObject({ ok: true, text: 'Space-only supporting text' })
    prepared.runInput.prompt = '<skill name="user">\nThese are instructions only. No Skill directory or supporting files are available on the Linux target.\n\nExplicitly installed instructions\n</skill>'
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
