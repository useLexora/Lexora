import type { ExtensionViews } from '@/modules/extensions'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { expect, it, vi } from 'vitest'
import { createContextMovePreparation } from '../prepareContextMove'

function fixture() {
  const views = [
    { id: 'plugin', resource: { scheme: 'extension' }, state: {} },
    { id: 'editor', resource: { scheme: 'file' }, state: { contextTabId: 'files' } },
    { id: 'inline', resource: { scheme: 'extension' }, state: { inlineOwner: 'editor' } },
    { id: 'other', resource: { scheme: 'extension' }, state: {} },
  ] as WorkbenchView[]
  const warn = vi.fn()
  const signal = new AbortController().signal
  const prepareClosePlan = vi.fn<ExtensionViews['prepareClosePlan']>().mockResolvedValue({ validate: () => true })
  const surfaces: ExtensionViews['surfaces'] = new Map()
  const confirm = vi.fn(async () => false)
  const prepare = createContextMovePreparation(() => Object.fromEntries(views.map(view => [view.id, view])), { surfaces, prepareClosePlan }, warn, confirm)
  return { views, prepare, prepareClosePlan, surfaces, signal, warn, confirm }
}

it('checks direct and embedded plugins only and revalidates ownership after opening the window', async () => {
  const f = fixture()
  const plan = await f.prepare(['files', 'plugin'], f.signal)
  expect(f.prepareClosePlan.mock.calls).toEqual([['plugin', f.signal], ['inline', f.signal]])
  expect(plan && plan.validate()).toBe(true)
  f.views.splice(2, 1)
  expect(plan && plan.validate()).toBe(false)
})

it('does not reload a plugin to preview a drag that can still be cancelled', async () => {
  const f = fixture()
  expect(await f.prepare(['files'], f.signal, true)).toBe(false)
  expect(await f.prepare(['plugin'], f.signal, true)).toBe(false)
  expect(await f.prepare(['text'], f.signal, true)).not.toBe(false)
  expect(f.prepareClosePlan).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
})

it('keeps dirty plugin documents in place even if the close handler allowed the move', async () => {
  const f = fixture()
  f.surfaces.set('inline', { documentInfo: { title: 'Draft', dirty: true } } as Parameters<typeof f.surfaces.set>[1])
  expect(await f.prepare(['files'], f.signal)).toBe(false)
  expect(f.warn).toHaveBeenCalledOnce()
})

it('prompts once for a group with unknown save state and respects cancellation', async () => {
  const f = fixture()
  for (const id of ['plugin', 'inline'])
    f.surfaces.set(id, { ready: true } as Parameters<typeof f.surfaces.set>[1])
  expect(await f.prepare(['plugin', 'files'], f.signal)).toBe(false)
  expect(f.confirm).toHaveBeenCalledOnce()
  f.confirm.mockResolvedValue(true)
  const plan = await f.prepare(['plugin', 'files'], f.signal)
  expect(plan && plan.validate()).toBe(true)
})

it('blocks loading views and rechecks writes and the session before moving', async () => {
  const f = fixture()
  const surface = { session: { token: 'first' }, ready: false, pendingWrites: new Map(), documentInfo: { dirty: false } } as Parameters<typeof f.surfaces.set>[1]
  f.surfaces.set('inline', surface)
  expect(await f.prepare(['files'], f.signal)).toBe(false)
  expect(f.warn).toHaveBeenCalledWith('files', f.signal, 'busy')
  surface.ready = true
  const plan = await f.prepare(['files'], f.signal)
  expect(plan && plan.validate()).toBe(true)
  surface.pendingWrites!.set('upload', null)
  expect(plan && plan.validate()).toBe(false)
  expect(await f.prepare(['files'], f.signal)).toBe(false)
  surface.pendingWrites!.clear()
  surface.session = null
  expect(plan && plan.validate()).toBe(false)
})

it('does not carry reload consent across a plugin replacement or a newly dirty document', async () => {
  const f = fixture()
  const surface = { ready: true } as Parameters<typeof f.surfaces.set>[1]
  f.surfaces.set('plugin', surface)
  f.confirm.mockImplementationOnce(async () => {
    f.surfaces.set('plugin', { ...surface })
    return true
  })
  expect(await f.prepare(['plugin'], f.signal)).toBe(false)
  f.confirm.mockImplementationOnce(async () => {
    f.surfaces.get('plugin')!.documentInfo = { title: 'Draft', dirty: true }
    return true
  })
  expect(await f.prepare(['plugin'], f.signal)).toBe(false)
  expect(f.prepareClosePlan).not.toHaveBeenCalled()
})

it('respects a plugin veto without requesting a second confirmation', async () => {
  const f = fixture()
  f.prepareClosePlan.mockResolvedValue(false)
  expect(await f.prepare(['plugin', 'files'], f.signal)).toBe(false)
  expect(f.prepareClosePlan).toHaveBeenCalledOnce()
  expect(f.warn).not.toHaveBeenCalled()
})
