import type { BuddyInProcessExtension } from '../../extensions/BuddyInProcessExtension'
import type { CreateBuddyResourceLoaderOptions } from '../createBuddyResourceLoader'
import process from 'node:process'
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { describe, expect, it, vi } from 'vitest'
import { createBuddyResourceLoader } from '../createBuddyResourceLoader'

const options: CreateBuddyResourceLoaderOptions = {
  cwd: process.cwd(),
  agentDir: process.cwd(),
  approvalPolicy: 'policy',
  executionProfile: 'read_only',
  directoryContext: '',
  boundedContextFiles: [{ path: 'AGENTS.md', content: 'Approved' }],
  approvedSkills: [],
  inProcessExtensions: [],
}

const registerTool: BuddyInProcessExtension['factory'] = (pi) => {
  pi.registerTool({
    name: 'lexora_sample',
    label: 'Sample',
    description: 'Sample tool',
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: {} }
    },
  })
}

const registerFlag: BuddyInProcessExtension['factory'] = (pi) => {
  pi.registerFlag('lexora_sample', { type: 'boolean' })
}

describe('buddy inline resources', () => {
  it.each([
    { kind: 'tool', factory: registerTool },
    { kind: 'flag', factory: registerFlag },
  ])('rejects a $kind registered by two different extensions', async ({ factory }) => {
    await expect(createBuddyResourceLoader({
      ...options,
      inProcessExtensions: [{ name: 'lexora-first', factory }, { name: 'lexora-second', factory }],
    })).rejects.toMatchObject({ code: 'BUDDY_EXTENSION_LOAD_FAILED' })
  })

  it('allows a tool and a flag to share the same name', async () => {
    const loader = await createBuddyResourceLoader({
      ...options,
      inProcessExtensions: [{ name: 'lexora-first', factory: registerTool }, { name: 'lexora-second', factory: registerFlag }],
    })
    const { extensions } = loader.getExtensions()
    expect(extensions.some(extension => extension.tools.has('lexora_sample'))).toBe(true)
    expect(extensions.some(extension => extension.flags.has('lexora_sample'))).toBe(true)
  })

  it('binds approved factories in order with fresh per-session state and no package discovery', async () => {
    const scan = vi.spyOn(DefaultResourceLoader.prototype, 'reload')
    const calls: string[] = []
    const make = () => createBuddyResourceLoader({
      ...options,
      inProcessExtensions: [
        {
          name: 'lexora-first',
          hidden: true,
          factory(pi) {
            calls.push('first')
            pi.events.on('sample', () => {
              calls.push('event')
            })
          },
        },
        {
          name: 'lexora-second',
          factory(pi) {
            calls.push('second')
            pi.events.emit('sample', {})
          },
        },
      ],
    })
    const loader = await make()
    const original = loader.getExtensions()
    expect(original.extensions).toContainEqual(expect.objectContaining({ path: '<inline:lexora-first>', hidden: true }))
    expect(loader.getAgentsFiles().agentsFiles).toEqual(options.boundedContextFiles)
    expect(loader.getPrompts().prompts).toEqual([])
    expect(loader.getThemes().themes).toEqual([])
    await loader.reload()
    expect(loader.getExtensions().runtime).not.toBe(original.runtime)
    expect((await make()).getExtensions().runtime).not.toBe(loader.getExtensions().runtime)
    expect(calls).toEqual(Array.from({ length: 3 }, () => ['first', 'second', 'event']).flat())
    expect(scan).not.toHaveBeenCalled()
  })

  it('invalidates earlier extension handles if a later factory fails', async () => {
    let retained: (() => unknown) | undefined
    await expect(createBuddyResourceLoader({
      ...options,
      inProcessExtensions: [
        { name: 'lexora-retained', factory(pi) { retained = () => pi.on('session_start', () => {}) } },
        { name: 'lexora-rejected', factory() { throw new Error('private-extension-details') } },
      ],
    })).rejects.toMatchObject({ code: 'BUDDY_EXTENSION_LOAD_FAILED' })
    expect(retained).toThrow('Buddy extension initialization failed')
  })
})
