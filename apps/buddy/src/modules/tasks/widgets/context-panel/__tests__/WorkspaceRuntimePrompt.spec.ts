// @vitest-environment jsdom
import type { RuntimeGate } from '../../../state/context-panel/useWorkspaceRuntimeGate'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive } from 'vue'
import { createMemoryHistory, createRouter, routerKey } from 'vue-router'
import WorkspaceRuntimePrompt from '../WorkspaceRuntimePrompt.vue'

it('delays only inspection and keeps update, retry and import actions available immediately', async () => {
  vi.useFakeTimers()
  const gate = shallowReactive<RuntimeGate>({
    binding: { spaceId: 'space', directoryId: 'directory', revision: 1 },
    workspace: 'test',
    feature: 'programs',
    name: 'SSH · test',
    stage: 'check',
  })
  const root = document.createElement('div')
  const run = vi.fn()
  const app = createApp(() => h(WorkspaceRuntimePrompt, { gate, compact: true, language: 'zh-CN', onRun: run }))
  app.provide(routerKey, createRouter({ history: createMemoryHistory(), routes: [] }))
  onTestFinished(() => {
    app.unmount()
    vi.useRealTimers()
  })
  app.mount(root)
  vi.advanceTimersByTime(299)
  await nextTick()
  expect(root.querySelector('[role="status"]')).toBeNull()
  vi.advanceTimersByTime(1)
  await nextTick()
  expect(root.querySelector('[role="status"]')).not.toBeNull()
  gate.stage = 'download'
  await nextTick()
  expect(root.querySelector('[role="status"]')).not.toBeNull()
  gate.stage = 'check'
  await nextTick()
  expect(root.textContent).toBe('')
  gate.stage = 'blocked'
  gate.action = 'update'
  gate.target = 'linux-x64'
  await nextTick()
  root.querySelector('button')!.click()
  expect(run).toHaveBeenCalledWith(false)
  gate.error = 'download'
  await nextTick()
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
  const [retry, local] = root.querySelectorAll('button')
  retry!.click()
  local!.click()
  expect(run.mock.calls).toEqual([[false], [false], [true]])
})
