import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'

/**
 * Classifier image support is stored as `sourceCapabilities.image` and a
 * `capabilities` entry of `image`. `imageInput` / `image-input` are accepted
 * so older or external catalog shapes still show the indicator.
 */
export function classifierSupportsImageInput(model: Pick<LocalRuntimeModelOption, 'capabilities' | 'capabilityOverrides' | 'sourceCapabilities'>): boolean {
  if (model.capabilityOverrides?.image !== undefined)
    return model.capabilityOverrides.image
  const imageInput = (model.sourceCapabilities as { imageInput?: boolean }).imageInput === true
  return model.sourceCapabilities.image
    || imageInput
    || model.capabilities.includes('image')
    || model.capabilities.includes('image-input')
}
