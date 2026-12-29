import type { ExtensionViewNotification } from '@buddy-shared/extensions/extensionEvents'
import type { TextComparison } from '@buddy-shared/extensions/extensionWorkspace'
import type { ExtensionDataPort } from '../../data/extensionDataPort'
import type { ExtensionContext } from '../../extensionContext'
import type { ExtensionSurface } from '../useExtensionViews'
import { expect, it } from 'vitest'
import { createExtensionWorkspace } from '../extensionWorkspace'

function fixture() {
  const input = { extensionId: 'tests.workspace', viewId: 'one', viewType: 'tests.workspace.files', directory: { spaceId: 'space', directoryId: 'folder', revision: 1, path: '' } }
  const session = { generation: 'generation' }
  const surface = { input, session, active: true, visible: true, eligible: true } as ExtensionSurface
  const manifest = { id: input.extensionId, name: 'Tools', permissions: { programs: ['rg'] }, contributes: { views: [{ id: input.viewType, location: 'context' }] } }
  const installed = [{ manifest, enabled: true, compatible: true, generation: session.generation }]
  const events: ExtensionViewNotification[] = []
  let changed!: () => void
  let read: (() => Promise<TextComparison>) | undefined
  let bound = true
  const scope: NonNullable<ReturnType<NonNullable<ExtensionDataPort['workspace']>>> = {
    local: true,
    dirty: paths => paths.includes('dirty.txt'),
    confirm: async (_, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(false))),
    openFile: async () => true,
    openDiff: (_, provider) => {
      read = provider
      return true
    },
    closeDiffs: () => { read = undefined },
  }
  const data: ExtensionDataPort = {
    workspace: () => bound ? scope : undefined,
    observeChanges: (_, listener) => {
      changed = listener
      return () => {}
    },
    binding: () => null,
  }
  const context = { data, state: { installed: { value: installed } } } as unknown as ExtensionContext
  const workspace = createExtensionWorkspace(context, surface, event => events.push(event))
  const request = (method: string, params: unknown) => workspace.request(`workspace.${method}`, params, () => {})
  function revoke() {
    bound = false
    changed()
  }
  return { surface, scope, events, request, workspace, read: () => read?.(), revoke }
}

it('keeps only the latest comparison reply and revokes open tabs, previews and confirmations with the directory', async () => {
  const f = fixture()
  const path = 'file.ts'
  try {
    await f.request('openDiff', { key: 'draft', path, label: 'Diff' })
    const one = f.read()
    const two = f.read()
    await expect(one).resolves.toBe('unavailable')
    const [first, second] = f.events.filter(event => event.type === 'workspace:diff:requested')
    expect(second!.data).toMatchObject({ key: 'draft', path })
    await f.request('diffReply', { id: first!.data.id, result: 'clean' })
    const result = { before: 'old', after: 'new' }
    await f.request('diffReply', { id: second!.data.id, result })
    await expect(two).resolves.toEqual(result)
    const pending = f.read()
    const preview = f.request('previewDiff', { path, result })
    const next = f.request('previewDiff', { path, result: 'binary' })
    await preview
    expect(f.surface.preview?.result).toBe('binary')
    const accepted = f.request('confirm', { title: 'Apply?', content: 'Selection', accept: 'Apply' })
    f.revoke()
    await next
    expect(f.surface.preview).toBeUndefined()
    await expect(pending).resolves.toBe('unavailable')
    await expect(accepted).resolves.toBe(false)
    expect(f.read()).toBeUndefined()
    await expect(f.request('execute', { kind: 'stat', paths: [path] })).rejects.toThrow('EXTENSION_METHOD_DENIED')
  }
  finally { f.workspace.dispose() }
})

it('rejects remote and inactive views and preserves unsaved edits before program dispatch', async () => {
  const f = fixture()
  const run = () => f.request('execute', { kind: 'run', program: 'rg', args: [], write: ['dirty.txt'] })
  try {
    await expect(run()).resolves.toBe('unsaved')
    f.scope.local = false
    await expect(run()).rejects.toThrow('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
    f.surface.visible = false
    await expect(run()).rejects.toThrow('EXTENSION_METHOD_DENIED')
    f.surface.visible = true
    f.surface.session = null
    await expect(run()).rejects.toThrow('EXTENSION_METHOD_DENIED')
  }
  finally { f.workspace.dispose() }
})
