import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { createIsolatedBuddySession } from '../../sessions/__tests__/isolatedBuddySession'
import { getNativeJournal } from '../manager'

describe('native session settlement', () => {
  it.each(['agent_settled', 'auto_retry_end'] as const)('releases existing idle waiters if an %s listener throws', async (failure) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-hosted-')))
    try {
      const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
      const model = runtime.getModels().find(model => model.provider === 'anthropic')!
      await runtime.setRuntimeApiKey(model.provider, 'offline-fixture')
      const { session, shutdown } = await createIsolatedBuddySession({
        agentDir: join(root, 'agent'),
        canonicalRoot: root,
        cwd: root,
        conversationsDirectory: join(root, 'conversations'),
        conversationId: 'hosted',
        branchId: 'main',
        approvalPolicy: 'policy',
        executionProfile: 'read_only',
        model,
        modelRuntime: runtime,
        thinkingLevel: 'off',
        resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
        inProcessExtensions: [],
      })
      const driver = getNativeJournal(session.sessionManager)!.driver
      const error = new Error('listener failed')
      const unsubscribe = session.subscribe((event) => {
        if (event.type === failure)
          throw error
      })
      let released = false
      vi.spyOn(session.agent, 'prompt').mockImplementation(async () => {
        void session.waitForIdle().then(() => {
          released = true
        })
        if (failure === 'auto_retry_end') {
          // Cancel after the retry delay but before the next response arrives.
          driver.step('response', 1)
          driver.step('retry', 1)
          driver.abort()
        }
      })
      try {
        await expect(session.prompt('test')).rejects.toBe(error)
        expect(session.isIdle).toBe(true)
        expect(driver.settling).toBe(false)
        expect(released).toBe(true)
      }
      finally {
        unsubscribe()
        await shutdown('quit')
      }
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
