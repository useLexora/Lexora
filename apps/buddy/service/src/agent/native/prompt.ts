import type { Api, Model, SystemMessage } from '@earendil-works/pi-ai'
import type { BeforeAgentStartEvent, ResourceLoader } from '@earendil-works/pi-coding-agent'
import { getCurrentSystemMessage } from './messages'

type Prompt = BeforeAgentStartEvent['systemPromptOptions']

export function createPromptOptions(
  loader: ResourceLoader,
  cwd: string,
  model: Model<Api>,
  selectedTools: string[],
): Prompt {
  return {
    cwd,
    model: { id: model.id, name: model.name, provider: model.provider },
    selectedTools,
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: loader.getAppendSystemPrompt().join('\n\n'),
    customPrompt: loader.getSystemPrompt(),
    sections: {},
    contextFiles: loader.getAgentsFiles().agentsFiles.map(file => ({ ...file })),
    skills: loader.getSkills().skills.map(skill => ({ ...skill })),
  }
}

function xml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function renderSections(options: Prompt, model: Model<Api>) {
  const sections: Record<string, string> = { preamble: options.customPrompt ?? '' }
  function add(name: string, content: string) {
    if (name === 'preamble' || !/^[a-z][a-z0-9_-]*$/.test(name))
      throw new Error('Invalid prompt section')
    if (content)
      sections[name] = `<${name}>\n${content}\n</${name}>`
  }
  add('addendum', options.appendSystemPrompt)
  if (options.contextFiles.length) {
    add('project_context', ['Project-specific instructions and guidelines:', ...options.contextFiles.map(file =>
      `<project_instructions path="${xml(file.path)}">\n${file.content}\n</project_instructions>`)].join('\n\n'))
  }
  const skills = options.skills.filter(s => !s.disableModelInvocation)
  if (skills.length && options.selectedTools.some(t => t === 'read' || t === 'bash')) {
    add('skills', [
      'Read the skill file when the task matches its description. Resolve relative paths from the skill directory.',
      '<available_skills>',
      ...skills.map(s => `<skill>\n<name>${xml(s.name)}</name>\n<description>${xml(s.description)}</description>\n<location>${xml(s.filePath)}</location>\n</skill>`),
      '</available_skills>',
    ].join('\n'))
  }
  const id = model.name === model.id ? '' : `id: ${model.id}, `
  add('model', `You are powered by the model ${model.name} (${id}provider: ${model.provider}).`)
  add('cwd', options.cwd.replaceAll('\\', '/'))
  for (const [name, content] of Object.entries(options.sections)) {
    if (content)
      add(name, content)
  }
  return sections
}

export function updatePrompt(
  options: Prompt,
  model: Model<Api>,
  history: Parameters<typeof getCurrentSystemMessage>[0],
): SystemMessage | undefined {
  const prior = getCurrentSystemMessage(history)?.sections ?? {}
  const next = renderSections(options, model)
  const changed: Record<string, string | null> = {}
  for (const key of new Set([...Object.keys(next), ...Object.keys(prior)])) {
    if (prior[key] !== next[key])
      changed[key] = next[key] ?? null
  }
  if (Object.keys(changed).length)
    return { role: 'system', timestamp: Date.now(), content: '', sections: changed }
}
