import type { ImageSupport } from '../../../../shared/images/imagePreferences'
import type { ImageGenerationRoute } from '../ImageGenerationGateway'
import { Check } from 'typebox/value'
import { describe, expect, it } from 'vitest'
import { createImageGenerationParameters, isImageGenerationToolInput } from '../imageGenerationToolParameters'

const input = { prompt: 'fixture', outputPath: 'fixture.png' }
const generator = route({ operations: ['generate'], maxReferenceImages: 0, sizes: ['1024x1024'], qualities: ['high'], backgrounds: ['opaque'] })
const fallback = route({ operations: ['generate'], maxReferenceImages: 0, sizes: ['1536x1024'], qualities: ['low'], backgrounds: ['transparent'] })
const editor = route({ operations: ['edit'], maxReferenceImages: 2, sizes: ['auto'], qualities: ['auto'], backgrounds: ['auto'] })

describe('image generation parameter contracts', () => {
  it('accepts complete candidate combinations and rejects impossible mixtures across fallback routes', () => {
    const schema = createImageGenerationParameters({ generate: [generator, fallback], edit: [] })
    expect(Check(schema, { ...input, output: { size: '1024x1024', quality: 'high', background: 'opaque' } })).toBe(true)
    expect(Check(schema, { ...input, output: { size: '1536x1024', quality: 'low', background: 'transparent' } })).toBe(true)
    expect(Check(schema, { ...input, output: { size: '1024x1024', quality: 'high', background: 'transparent' } })).toBe(false)
    expect(schema.type).toBe('object')
  })

  it('does not advertise omittable output when generation has no default candidate but editing does', () => {
    const schema = createImageGenerationParameters({ generate: [generator], edit: [editor] })
    expect(Check(schema, input)).toBe(false)
    expect(Check(schema, { ...input, output: {}, images: ['artifact:reference-1'] })).toBe(true)
    expect(Check(schema, { ...input, output: { size: '1024x1024', quality: 'high', background: 'opaque' } })).toBe(true)
  })

  it.each([
    { images: [] },
    { images: [' '] },
    { images: ['one', 'one'] },
    { images: ['one', 'two', 'three'] },
    { images: ['one'], referenceIds: ['two'] },
    { images: ['artifact:'] },
    { images: ['attachment:abc/def'] },
    { images: ['https://example.test/file.png'] },
    { images: [`image:${'a'.repeat(64)}`] },
    { referenceIds: [] },
    { referenceIds: ['one', 'one'] },
    { referenceIds: ['one', 'two', 'three'] },
    { referenceIds: [' '] },
    { prompt: '   ' },
    { outputPath: '   ' },
    { reference: { mode: 'latest' } },
    { reference: { mode: 'resources', resourceIds: ['one'] } },
  ])('rejects ambiguous, whitespace-only or legacy selections: %j', (selection) => {
    expect(isImageGenerationToolInput(createImageGenerationParameters({ generate: [], edit: [editor] }), { ...input, ...selection })).toBe(false)
  })

  it('keeps multi-character and spaced paths and prompts free of restrictive schema patterns', () => {
    const schema = createImageGenerationParameters({ generate: [generator], edit: [editor] })
    const rich = {
      outputPath: 'D:\\my outputs\\edited image.png',
      prompt: 'Keep image 1 unchanged and apply style',
      output: {},
      images: ['artifact:artifact-id-1', '中文 名称.png'],
    }
    expect(Check(schema, rich)).toBe(true)
    expect(isImageGenerationToolInput(schema, rich)).toBe(true)
    const properties = schema.properties as Record<string, { pattern?: string, items?: { pattern?: string } }>
    expect(properties.outputPath?.pattern).toBeUndefined()
    expect(properties.prompt?.pattern).toBeUndefined()
    expect(properties.images?.items?.pattern).toBeUndefined()
  })

  it('requires references for edit-only routes and excludes them for generation-only routes', () => {
    const editOnly = createImageGenerationParameters({ generate: [], edit: [editor] })
    expect(Check(editOnly, input)).toBe(false)
    expect(Check(editOnly, { ...input, images: ['attachment:reference-1'] })).toBe(true)
    expect(editOnly.properties).not.toHaveProperty('referenceIds')
    expect(isImageGenerationToolInput(editOnly, { ...input, referenceIds: ['reference-1'] })).toBe(true)
    const generateOnly = createImageGenerationParameters({ generate: [generator], edit: [] })
    expect(generateOnly.properties).not.toHaveProperty('images')
    expect(Check(generateOnly, { ...input, output: { size: '1024x1024', quality: 'high', background: 'opaque' }, referenceIds: ['reference-1'] })).toBe(false)
  })
})

function route(support: ImageSupport): ImageGenerationRoute {
  return { target: { kind: 'plugin', extensionId: 'fixture', modelId: 'fixture' }, title: 'Fixture', capabilitySource: 'backend_declaration', support }
}
