import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { terminalTargetSchema } from './desktopTerminal'

export const terminalDirectoryRpc = {
  method: 'desktopTerminal.resolveDirectory',
  input: terminalTargetSchema,
  response: z.string().min(1).nullable(),
} as const satisfies RuntimeRequestContract
