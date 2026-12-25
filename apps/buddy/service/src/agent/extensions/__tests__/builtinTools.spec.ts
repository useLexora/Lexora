import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createPowerShellToolDefinition, createWriteToolDefinition } from '@earendil-works/pi-coding-agent'
import { expect, it } from 'vitest'
import { createBuiltinTools } from '../builtinTools'

type Declaration = Pick<ToolDefinition, 'name' | 'description' | 'parameters' | 'outputSchema' | 'promptSnippet' | 'promptGuidelines' | 'constrainedSampling' | 'executionMode'> & { strict?: boolean }

function declaration(tool: Declaration) {
  const { name, description, parameters, outputSchema, promptSnippet, promptGuidelines, strict, constrainedSampling, executionMode } = tool
  return { name, description, parameters, outputSchema, promptSnippet, promptGuidelines, strict, constrainedSampling, executionMode }
}

it('preserves the model-facing built-in declarations and prompt instructions', () => {
  const directory = import.meta.dirname
  const legacy = [createBashToolDefinition, createPowerShellToolDefinition, createEditToolDefinition, createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition]
  expect(createBuiltinTools(directory).map(declaration)).toEqual(legacy.map(create => declaration(create(directory))))
})
