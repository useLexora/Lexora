import type { WorkspaceComparison } from '@buddy-shared/extensions/extensionWorkspace'
import type { ExtensionDataPort } from '../../data/extensionDataPort'
import type { ExtensionContext } from '../../extensionContext'
import type { ExtensionSurface } from '../useExtensionViews'
import { expect, it, vi } from 'vitest'
import { createExtensionWorkspace } from '../extensionWorkspace'

function fixture(remotePrograms?: string[]) {
  const input = { extensionId: 'tests.workspace', viewId: 'one', viewType: 'tests.workspace.files', directory: { spaceId: 'space', directoryId: 'folder', revision: 1, path: '' } }
  const session = { generation: 'generation' }
  const surface = { input, session, active: true, visible: true, eligible: true } as ExtensionSurface
  const manifest = { id: input.extensionId, name: 'Tools', permissions: { programs: ['rg', 'node'], remotePrograms }, contributes: { views: [{ id: input.viewType, location: 'context' }] } }
  const installed = [{ manifest, enabled: true, compatible: true, generation: session.generation }]
  let changed!: () => void
  let snapshot: WorkspaceComparison | undefined
  let bound = true
  const scope: NonNullable<ReturnType<NonNullable<ExtensionDataPort['workspace']>>> = {
    local: true,
    dirty: paths => paths.includes('dirty.txt'),
    confirm: async (_, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(false))),
    openFile: async () => true,
    openDiff: (item) => {
      snapshot = item
      return true
    },
    closeDiffs: () => { snapshot = undefined },
  }
  const data: ExtensionDataPort = {
    workspace: () => bound ? scope : undefined,
    observeChanges: (_, listener) => {
      changed = listener
      return () => {}
    },
    binding: () => null,
  }
  const viewRequest = vi.fn()
  const context = { data, state: { installed: { value: installed }, api: { viewRequest } } } as unknown as ExtensionContext
  const workspace = createExtensionWorkspace(context, surface, () => {})
  const request = (method: string, params: unknown, focused = () => {}) => workspace.request(`workspace.${method}`, params, focused)
  function revoke() {
    bound = false
    changed()
  }
  return { surface, scope, request, workspace, snapshot: () => snapshot, revoke, viewRequest }
}

it('requires a focused view and a complete comparison, preserving snapshots across visibility changes until disposal', async () => {
  const f = fixture()
  const item = { key: 'draft', path: 'file.ts', label: 'Diff' }
  const snapshot = { ...item, result: { before: 'old', after: 'new' } }
  try {
    await expect(f.request('openDiff', item)).rejects.toThrow()
    await expect(f.request('openDiff', { ...item, result: { before: 'old' } })).rejects.toThrow()
    await expect(f.request('openDiff', { ...snapshot, path: '../outside' })).rejects.toThrow()
    await expect(f.request('openDiff', snapshot, () => {
      throw new Error('UNFOCUSED')
    })).rejects.toThrow('UNFOCUSED')
    expect(f.snapshot()).toBeUndefined()
    await expect(f.request('openDiff', snapshot)).resolves.toBe(true)
    f.surface.visible = false
    f.workspace.reset()
    await expect(f.request('openDiff', { ...item, result: 'clean' })).rejects.toThrow('EXTENSION_METHOD_DENIED')
    expect(f.snapshot()).toEqual(snapshot)
    f.surface.visible = true
    await f.request('openDiff', { ...item, result: 'binary' })
    expect(f.snapshot()?.result).toBe('binary')
  }
  finally { f.workspace.dispose() }
  expect(f.snapshot()).toBeUndefined()
})

it('revokes snapshots, previews and confirmations with the directory', async () => {
  const f = fixture()
  const path = 'file.ts'
  const result = { before: 'old', after: 'new' }
  const snapshot = { key: 'draft', path, label: 'Diff', result }
  try {
    await f.request('openDiff', snapshot)
    const preview = f.request('previewDiff', { path, result })
    const next = f.request('previewDiff', { path, result: 'binary' })
    await preview
    expect(f.surface.preview?.result).toBe('binary')
    const accepted = f.request('confirm', { title: 'Apply?', content: 'Selection', accept: 'Apply' })
    f.revoke()
    await next
    expect(f.surface.preview).toBeUndefined()
    await expect(accepted).resolves.toBe(false)
    expect(f.snapshot()).toBeUndefined()
    await expect(f.request('openDiff', snapshot)).rejects.toThrow('EXTENSION_METHOD_DENIED')
    await expect(f.request('execute', { kind: 'stat', paths: [path] })).rejects.toThrow('EXTENSION_METHOD_DENIED')
  }
  finally { f.workspace.dispose() }
})

it('allows remote reads and only listed remote programs, protecting dirty files before dispatch', async () => {
  const f = fixture(['rg'])
  const run = (program: string, write?: string[]) => f.request('execute', { kind: 'run', program, args: [], write })
  const stat = [{ kind: 'file', size: 5, modified: '2026-01-01', executable: false }]
  const result = { code: 0, stdout: 'hello', stderr: '', binary: false, truncated: false }
  try {
    f.scope.local = false
    f.viewRequest.mockResolvedValueOnce(stat).mockResolvedValueOnce({ text: 'hello' }).mockResolvedValueOnce(result)
    await expect(run('node', ['dirty.txt'])).rejects.toThrow('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
    await expect(run('rg', ['dirty.txt'])).resolves.toBe('unsaved')
    await expect(f.request('execute', { kind: 'stat', paths: ['a.txt'] })).resolves.toEqual(stat)
    await expect(f.request('execute', { kind: 'readText', path: 'a.txt' })).resolves.toEqual({ text: 'hello' })
    await expect(run('rg')).resolves.toEqual(result)
    f.scope.local = true
    f.viewRequest.mockResolvedValueOnce(result)
    await expect(run('node')).resolves.toEqual(result)
  }
  finally { f.workspace.dispose() }
})

it('rejects remote operations without a remote grant and rejects inactive views', async () => {
  const f = fixture()
  const run = () => f.request('execute', { kind: 'run', program: 'rg', args: [], write: ['dirty.txt'] })
  try {
    await expect(run()).resolves.toBe('unsaved')
    f.scope.local = false
    await expect(run()).rejects.toThrow('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
    await expect(f.request('execute', { kind: 'stat', paths: ['a.txt'] })).rejects.toThrow('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
    await expect(f.request('execute', { kind: 'readText', path: 'a.txt' })).rejects.toThrow('EXTENSION_LOCAL_WORKSPACE_REQUIRED')
    f.surface.visible = false
    await expect(run()).rejects.toThrow('EXTENSION_METHOD_DENIED')
    f.surface.visible = true
    f.surface.session = null
    await expect(run()).rejects.toThrow('EXTENSION_METHOD_DENIED')
  }
  finally { f.workspace.dispose() }
})
