import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { BuddyCapabilityContext } from '../../agent/extensions/BuddyCapability'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { afterEach, expect, it } from 'vitest'
import { BUDDY_AVATAR_MAX_BYTES } from '../../../../shared/buddies/buddyApi'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { BuddyServiceError } from '../../rpc/runtimeRequest'
import { createBuddyRepository } from '../../storage/buddyRepository'
import { openBuddyDatabase } from '../../storage/database'
import { createBuddiesCapability } from '../buddiesExtension'
import { BuddiesService } from '../BuddiesService'

let root: string
let database: DatabaseSync
let service: BuddiesService
afterEach(async () => {
  service?.dispose()
  database?.close()
  if (root)
    await rm(root, { force: true, recursive: true })
})

async function fixture(options: Pick<BuddyCapabilityContext, 'linuxWorkspace' | 'linuxSessionWorkspace'> = {}) {
  root = await mkdtemp(join(tmpdir(), 'lexora-buddies-tools-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  database = openBuddyDatabase({ databasePath: ':memory:' })
  service = new BuddiesService(createBuddyRepository(database))
  const context = { ...options, conversationId: 'test', cwd: workspace, executionProfile: 'workspace_write' as const, grants: [{ kind: 'workspace' as const, root: workspace, canonicalRoot: workspace, grantId: 'test' }], getRunId: () => 'run', sessionMode: 'interactive' as const, signal: new AbortController().signal }
  const capability = createBuddiesCapability(context, service, () => 'default')
  const tools = new Map<string, ToolDefinition>()
  await capability.extension.factory({
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool)
    },
  } as never)
  return {
    workspace,
    initial: service.get('default'),
    context,
    capability,
    call: (name: string, input: unknown) => tools.get(`lexora_buddy_${name}`)!.execute('call', input as never, undefined, undefined, {} as never),
  }
}

it('edits through the registered tools, hides avatar bytes and preserves concurrent changes', async () => {
  const f = await fixture()
  const image = new PhotonImage(new Uint8Array(4 * 4 * 4).fill(255), 4, 4)
  try {
    await writeFile(join(f.workspace, 'avatar.png'), Buffer.from(image.get_bytes()))
  }
  finally {
    image.free()
  }
  const updated = await f.call('update', { buddyId: 'default', expectedRevision: f.initial.revision, name: '小海', avatarPath: 'avatar.png' })
  expect(updated.details).toEqual({ ok: true })
  expect(service.get('default')).toMatchObject({ name: '小海', revision: f.initial.revision + 1, avatar: expect.stringMatching(/^data:image\/png;base64,/) })
  const avatar = service.get('default').avatar!
  expect(service.get('default').customAvatars).toEqual([avatar])
  const snapshot = await f.call('get', { buddyId: 'default' })
  expect(JSON.stringify(snapshot)).toContain('hasCustomAvatar')
  const list = await f.call('list', {})
  expect(JSON.stringify(list)).not.toContain('base64')
  expect(JSON.stringify(list)).not.toContain('instructions')
  for (const result of [updated, snapshot]) {
    expect(JSON.stringify(result)).toContain('customAvatarCount')
    expect(JSON.stringify(result)).not.toContain('base64')
    expect(JSON.stringify(result)).not.toContain('customAvatars')
  }
  const stale = await f.call('update', { buddyId: 'default', expectedRevision: f.initial.revision, name: 'Old draft' })
  expect(stale.details).toMatchObject({ ok: false, code: 'BUDDY_CONFLICT' })
  expect(service.get('default').name).toBe('小海')
  await f.call('update', { buddyId: 'default', expectedRevision: f.initial.revision + 1, avatarPath: null })
  expect(service.get('default')).toMatchObject({ avatar: null, name: '小海', customAvatars: [avatar] })
  await service.update({ buddyId: 'default', expectedRevision: service.get('default').revision, avatar: 'preset:actor-classic' })
  const preset = await f.call('get', { buddyId: 'default' })
  expect(JSON.parse(preset.content.filter(part => part.type === 'text').map(part => part.text).join(''))).toMatchObject({ hasCustomAvatar: false, customAvatarCount: 1 })
  expect(JSON.stringify(preset)).not.toContain('base64')
})

it('keeps mutations behind write permission and rejects avatar symlinks outside grants', async () => {
  const f = await fixture()
  const input = { buddyId: 'default', expectedRevision: f.initial.revision, name: 'Denied' }
  const classification = await f.capability.classify({ type: 'tool_call', toolCallId: 'call', toolName: 'lexora_buddy_update', input } as never, f.context.signal)
  if (!classification || 'blocked' in classification)
    throw new Error('Expected a classified profile mutation')
  const decision = await new PermissionEngine().decide({ ...classification, approvalPolicy: 'policy', approvalAvailable: true, arguments: input, cwd: f.workspace, grants: f.context.grants, owner: { kind: 'conversation', id: 'test' }, profile: 'read_only', toolName: 'lexora_buddy_update' })
  expect(decision).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
  const request = { ...classification, approvalPolicy: 'policy' as const, approvalAvailable: true, arguments: input, cwd: f.workspace, grants: f.context.grants, owner: { kind: 'conversation' as const, id: 'test' }, profile: 'workspace_write' as const, toolName: 'lexora_buddy_update' }
  await expect(new PermissionEngine().decide(request)).resolves.toEqual({ type: 'allow' })
  await expect(new PermissionEngine().decide({ ...request, approvalPolicy: 'manual' })).resolves.toMatchObject({ type: 'ask' })
  await expect(new PermissionEngine().decide({ ...request, toolName: 'write' })).resolves.toMatchObject({ type: 'deny', code: 'VALIDATION_FAILED' })
  const outside = join(root, 'outside.png')
  await writeFile(outside, 'private content')
  await symlink(outside, join(f.workspace, 'linked.png'))
  const result = await f.call('update', { buddyId: 'default', expectedRevision: f.initial.revision, name: 'Denied', avatarPath: 'linked.png' })
  expect(result.details).toMatchObject({ ok: false, code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
  expect(service.get('default')).toMatchObject({ name: 'Lexora', avatar: null, revision: f.initial.revision })
})

it('uses bounded Linux avatar bytes, never a same-name host file even when the remote read fails', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
  const f = await fixture({
    linuxWorkspace: { alias: 'project', identity: 'a'.repeat(64), user: 'guest', uid: 1000, home: '/home/guest' },
    linuxSessionWorkspace: {
      async bytes(path, limit, signal) {
        signal!.throwIfAborted()
        if (path !== 'avatar.png' || limit !== BUDDY_AVATAR_MAX_BYTES)
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        return png
      },
      async classify() { throw new Error('Unexpected classification outside the permission engine') },
      async writeBytes() { throw new Error('Unexpected Linux write') },
    },
  })
  await writeFile(join(f.workspace, 'avatar.png'), 'invalid host image')
  await writeFile(join(f.workspace, 'host.png'), png)
  const input = { buddyId: 'default', expectedRevision: f.initial.revision, avatarPath: 'avatar.png' }
  expect(await f.capability.classify({ type: 'tool_call', toolCallId: 'call', toolName: 'lexora_buddy_update', input } as never, f.context.signal)).toEqual({ access: 'write', paths: [{ path: 'avatar.png', mode: 'existing' }] })
  expect((await f.call('update', input)).details).toEqual({ ok: true })
  expect(service.get('default').customAvatars).toHaveLength(1)
  expect((await f.call('create', { name: 'Denied', avatarPath: 'host.png' })).details).toEqual({ ok: false, code: 'DIRECTORY_NOT_AUTHORIZED' })
  expect(service.list().buddies.some(buddy => buddy.name === 'Denied')).toBe(false)
})

it('keeps Core profile changes but refuses avatar paths when a Linux reader is unavailable', async () => {
  const f = await fixture({ linuxWorkspace: { distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7', distributionName: 'Test Linux', user: 'guest', uid: 1000, home: '/home/guest' } })
  const input = { name: 'Reviewer', avatarPath: 'avatar.png' }
  expect(await f.capability.classify({ type: 'tool_call', toolCallId: 'call', toolName: 'lexora_buddy_create', input } as never, f.context.signal)).toEqual({ blocked: true, reason: 'DIRECTORY_NOT_AUTHORIZED' })
  expect((await f.call('create', input)).details).toEqual({ ok: false, code: 'DIRECTORY_NOT_AUTHORIZED' })
  expect((await f.call('create', { ...input, avatarPath: null })).details).toEqual({ ok: true })
  expect((await f.call('update', { buddyId: 'default', expectedRevision: f.initial.revision, name: 'Updated' })).details).toEqual({ ok: true })
  expect(service.get('default').name).toBe('Updated')
})

it('supports the companion lifecycle through tools without exposing avatar payloads', async () => {
  const f = await fixture()
  const result = await f.call('create', { name: 'Reviewer', description: 'Checks changes' })
  expect(result.details).toEqual({ ok: true })
  const created = service.list().buddies.find(buddy => buddy.name === 'Reviewer' && buddy.kind === 'actor')!
  expect(created).toMatchObject({ name: 'Reviewer', description: 'Checks changes' })
  const list = await f.call('list', {})
  expect(JSON.stringify(list)).toContain('defaultBuddyId')
  expect(JSON.parse(list.content.filter(part => part.type === 'text').map(part => part.text).join('')).currentBuddyId).toBe('default')
  expect((await f.call('set_default', { buddyId: created.id, expectedCatalogRevision: service.list().revision })).details).toEqual({ ok: true })
  const current = await f.call('list', {})
  expect(JSON.parse(current.content.filter(part => part.type === 'text').map(part => part.text).join(''))).toMatchObject({ defaultBuddyId: created.id, currentBuddyId: 'default' })
  expect((await f.call('delete', { buddyId: created.id, expectedRevision: 1 })).details).toMatchObject({ code: 'BUDDY_DEFAULT_PROTECTED' })
  expect((await f.call('reset_profile', { buddyId: created.id, expectedRevision: 1 })).details).toMatchObject({ code: 'BUDDY_RESET_UNAVAILABLE' })
  await f.call('set_default', { buddyId: 'default', expectedCatalogRevision: service.list().revision })
  expect((await f.call('delete', { buddyId: created.id, expectedRevision: 1 })).details).toEqual({ ok: true })
  expect((await f.call('get', { buddyId: created.id })).details).toEqual({ ok: true })
  expect(service.get(created.id).deletedAt).not.toBeNull()
  for (const [name, input] of [
    ['create', { name: 'New' }],
    ['delete', { buddyId: created.id, expectedRevision: 1 }],
    ['reset_profile', { buddyId: 'default', expectedRevision: f.initial.revision }],
    ['set_default', { buddyId: created.id, expectedCatalogRevision: 1 }],
  ] as const) {
    const toolName = `lexora_buddy_${name}`
    const classification = await f.capability.classify({ type: 'tool_call', toolCallId: 'call', toolName, input } as never, f.context.signal)
    if (!classification || 'blocked' in classification)
      throw new Error('Expected a classified profile mutation')
    await expect(new PermissionEngine().decide({ ...classification, approvalPolicy: 'policy', approvalAvailable: true, arguments: input, cwd: f.workspace, grants: f.context.grants, owner: { kind: 'conversation', id: 'test' }, profile: 'read_only', toolName })).resolves.toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
  }
})
