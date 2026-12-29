import { z } from 'zod'

export function compareReleaseVersions(left: string, right: string): number {
  const [leftCore, leftBeta] = left.split('-beta.')
  const [rightCore, rightBeta] = right.split('-beta.')
  const a = leftCore!.split('.').map(BigInt)
  const b = rightCore!.split('.').map(BigInt)
  for (let index = 0; index < 3; index++) {
    if (a[index]! > b[index]!)
      return 1
    if (a[index]! < b[index]!)
      return -1
  }
  if (leftBeta === rightBeta)
    return 0
  if (leftBeta === undefined)
    return 1
  if (rightBeta === undefined)
    return -1
  return BigInt(leftBeta) > BigInt(rightBeta) ? 1 : -1
}

export const releaseVersionSchema = z.string().max(32).regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/)
