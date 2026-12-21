export function inlineArtifactImageRef(id: string) {
  return `artifact-image:${id}`
}

export function readInlineArtifactImageId(src: string): string | undefined {
  return /^artifact-image:([\w-]{1,256})$/.exec(src)?.[1]
    ?? /^lexora-artifact:\/\/(?:preview|media)\/([\w-]{1,256})(?:\?v=[^&#\s]*)?$/.exec(src)?.[1]
}
