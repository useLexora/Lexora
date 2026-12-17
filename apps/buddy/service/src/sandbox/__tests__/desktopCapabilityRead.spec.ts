import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { link, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { describe, expect, it, onTestFinished } from 'vitest'
import { MutationCoordinator } from '../../changes/MutationCoordinator'
import { SessionToolResults } from '../../toolResults/SessionToolResults'
import { createDesktopCapability } from '../desktopCapability'

async function authorizedRead() {
  const controller = new AbortController()
  const { signal } = controller
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'buddy-desktop-read-')))
  onTestFinished(async () => {
    controller.abort()
    await rm(cwd, { force: true, recursive: true })
  })
  const path = join(cwd, 'document')
  const other = join(cwd, 'other')
  await writeFile(path, 'allowed')
  await writeFile(other, 'private')
  const toolResults = new SessionToolResults({ signal, getOwner: () => ({ runId: 'run', branchId: 'branch' }) })
  const capability = createDesktopCapability({
    cwd,
    toolResults,
    getRunContext: () => null,
    getProfile: () => 'read_only',
    mutations: new MutationCoordinator(),
    assertExecutionAllowed: () => {},
    assertPermit: () => {},
  })
  const tools: ToolDefinition[] = []
  await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.push(tool) } as never)
  const tool = tools.find(tool => tool.name === 'lexora_desktop_read')!
  const event = { type: 'tool_call', toolName: tool.name, toolCallId: 'call', input: { path } } as const
  const classification = await capability.classify(event, signal)
  if (!classification || 'blocked' in classification || !classification.validateBeforeExecution)
    throw new Error('Expected a classified desktop read')
  expect(classification).toMatchObject({ access: 'read', executionTarget: 'desktop', paths: [{ path, fileSystem: 'desktop' }] })
  expect(await classification.validateBeforeExecution()).toBeNull()
  return { path, other, read: () => tool.execute(event.toolCallId, event.input, signal, undefined, {} as never) }
}

describe('desktop native file reads', () => {
  it('returns an ordinary file as a session result', async () => {
    const { read } = await authorizedRead()
    await expect(read()).resolves.toMatchObject({ structuredContent: { text: 'allowed' } })
  })

  it('rejects a hard link substituted after the final path validation', async () => {
    const { path, other, read } = await authorizedRead()
    await unlink(path)
    await link(other, path)
    await expect(read()).rejects.toMatchObject({ code: 'BOUNDED_FILE_READ_FAILED' })
  })

  it.skipIf(process.platform === 'win32')('rejects a same-directory symlink substituted after the final path validation', async () => {
    const { path, read } = await authorizedRead()
    await unlink(path)
    await symlink('other', path)
    await expect(read()).rejects.toMatchObject({ code: 'BOUNDED_FILE_READ_FAILED' })
  })
})
