import type { Static } from 'typebox'
import { Type } from 'typebox'
import { Check } from 'typebox/value'

export const imageTransformParameters = Type.Object({
  despill: Type.Optional(Type.Number({ maximum: 1, minimum: 0 })),
  keyColor: Type.Optional(Type.String({ pattern: '^#[0-9A-Fa-f]{6}$' })),
  outputPath: Type.String({
    description: 'PNG output path in the current workspace. The .png extension is optional.',
    maxLength: 4096,
    minLength: 1,
  }),
  softness: Type.Optional(Type.Number({ maximum: 442, minimum: 0 })),
  sourceArtifactId: Type.String({ maxLength: 256, minLength: 1 }),
  tolerance: Type.Optional(Type.Number({ maximum: 442, minimum: 0 })),
}, { additionalProperties: false })

export type ImageTransformToolInput = Static<typeof imageTransformParameters>

export function isImageTransformToolInput(input: unknown): input is ImageTransformToolInput {
  return Check(imageTransformParameters, input)
    && input.outputPath.trim().length > 0
    && input.sourceArtifactId.trim().length > 0
}
