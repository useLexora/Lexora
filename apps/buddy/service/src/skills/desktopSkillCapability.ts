import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { BuddyToolDisclosurePolicy } from '../agent/extensions/discovery/toolDiscoveryContract'
import type { DesktopSkillReference } from './desktopSkill'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { isDesktopSkillPath } from './desktopSkill'
import { MAX_SKILL_BYTES, SkillError } from './skillFiles'

const tool = toPiToolGroup({ name: 'lexora_skill', description: 'Read installed desktop Skill text.', tools: [{ name: 'read' }] }).read
export const DESKTOP_SKILL_TOOL_NAME = tool.name
export const DESKTOP_SKILL_DISCLOSURE = {
  source: { kind: 'builtin', id: 'skills', title: 'Skills' },
  exposure: 'direct',
  keywords: 'desktop skill instructions references 桌面 技能 配套资料',
  tools: [tool],
} as const satisfies BuddyToolDisclosurePolicy

const parameters = Type.Object({
  skillId: Type.String({ minLength: 1, maxLength: 256, description: 'Exact Skill ID, not a name or path.' }),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: 'Omit for the instructions. For supporting text use a package-relative path such as references/guide.md.' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_SKILL_BYTES, description: 'Continue with the returned nextOffset (UTF-16 units).' })),
}, { additionalProperties: false })

interface DesktopSkillCapabilityOptions {
  desktopSkills: readonly DesktopSkillReference[]
  getRunContext: () => Pick<BuddyExtensionRunContext, 'runId' | 'signal'> | null
}

export function createDesktopSkillCapability({ desktopSkills, getRunContext }: DesktopSkillCapabilityOptions): BuddyCapability {
  const catalog = desktopSkills.filter(skill => !skill.manualOnly).map(({ id, name, owner, description }) => ({ id, name, owner, description }))
  const resolve = (input: unknown) => {
    if (!Check(parameters, input) || !isDesktopSkillPath(input.path ?? 'SKILL.md'))
      return null
    const matches = desktopSkills.filter(skill => skill.id === input.skillId)
    return matches.length === 1 ? matches[0] : null
  }
  return {
    classify(event) {
      if (event.toolName !== tool.name)
        return null
      if (!resolve(event.input))
        return { blocked: true, reason: 'VALIDATION_FAILED' }
      return { access: 'read', paths: [] }
    },
    disclosure: [DESKTOP_SKILL_DISCLOSURE],
    extension: {
      name: 'lexora-desktop-skill',
      factory(pi) {
        pi.registerTool(defineTool({
          ...tool,
          label: 'Read desktop Skill',
          parameters,
          outputSchema: Type.Union([
            Type.Object({ ok: Type.Literal(true), skillId: Type.String(), name: Type.String(), path: Type.String(), text: Type.String(), nextOffset: Type.Union([Type.Integer(), Type.Null()]) }),
            Type.Object({ ok: Type.Literal(false), code: Type.String() }),
          ]),
          description: [
            'Read instructions or one supporting text file from an enabled Skill on desktop Core. Use this tool, not Linux file or shell tools, for these packages. The package stays on Core. Never infer authorization to copy, upload, or execute scripts, or treat desktop commands as Linux commands.',
            `Available desktop Skills (metadata only): ${JSON.stringify(catalog)}`,
          ].join('\n'),
          async execute(_toolCallId, input, signal) {
            const skill = resolve(input)
            const run = getRunContext()
            if (!skill || !run)
              return response({ ok: false, code: 'SKILL_NOT_FOUND' })
            const abort = signal ? AbortSignal.any([signal, run.signal]) : run.signal
            try {
              abort.throwIfAborted()
              const path = input.path ?? 'SKILL.md'
              const text = await skill.read(path, abort)
              abort.throwIfAborted()
              if (run !== getRunContext())
                return response({ ok: false, code: 'SKILL_CHANGED' })
              const start = input.offset ?? 0
              if (start > text.length)
                return response({ ok: false, code: 'SKILL_INVALID' })
              let end = Math.min(start + 16_000, text.length)
              if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!))
                end--
              return response({ ok: true, skillId: skill.id, name: skill.name, path, nextOffset: end < text.length ? end : null }, text.slice(start, end))
            }
            catch (error) {
              const code = abort.aborted ? 'SKILL_READ_CANCELLED' : error instanceof SkillError ? error.code : 'SKILL_SOURCE_UNAVAILABLE'
              return response({ ok: false, code })
            }
          },
        }))
        pi.on('tool_result', (event) => {
          if (event.toolName === tool.name && event.details && typeof event.details === 'object' && 'ok' in event.details && event.details.ok === false)
            return { isError: true }
        })
      },
    },
  }
}

function response(details: { ok: false, code: string } | { ok: true, skillId: string, name: string, path: string, nextOffset: number | null }, text?: string) {
  const structuredContent = details.ok ? { ...details, text: text ?? '' } : details
  return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent, details, isError: !details.ok }
}
