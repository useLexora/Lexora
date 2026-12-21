import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { expect, it } from 'vitest'
import { createOutputPresentationExtension } from '../outputPresentationExtension'

it('pairs image names with their inline references while preserving every delivered artifact ID', async () => {
  const outputs = [
    { id: 'after-id', name: 'after.png', kind: 'file', mimeType: 'image/png' },
    { id: 'report-id', name: 'report.txt', kind: 'file', mimeType: 'text/plain' },
    { id: 'before-id', name: 'before.png', kind: 'file', mimeType: 'image/png' },
  ] as const
  const tools: ToolDefinition[] = []
  const extension = createOutputPresentationExtension({
    artifactService: { presentOutputs: async () => [...outputs] },
    conversationId: 'conversation-1',
    cwd: '/workspace',
    grants: [],
    getRunId: () => 'run-1',
  })
  await extension.factory({ registerTool: (tool: ToolDefinition) => tools.push(tool), on() {} } as unknown as ExtensionAPI)
  const result = await tools[0]!.execute('call', { paths: outputs.map(output => output.name) }, undefined, undefined, {} as ExtensionToolContext)
  const receipt = result.content.find(part => part.type === 'text')!
  expect(JSON.parse(receipt.text)).toEqual({
    artifactIds: ['after-id', 'report-id', 'before-id'],
    presentedCount: 3,
    images: [
      { name: 'after.png', inlineRef: 'artifact-image:after-id' },
      { name: 'before.png', inlineRef: 'artifact-image:before-id' },
    ],
  })
})
