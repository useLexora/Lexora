import { z } from 'zod'
import { productIdSchema } from '../productProtocol/scalars'
import { deviceProfileSchema, deviceStateSchema, pairingPinSchema, pairingQrSchema, privateNetworkPinSchema } from './pairing'

export const pairedDeviceSchema = deviceStateSchema.extend({ profile: deviceProfileSchema.optional() }).strict()

export const relayOriginSchema = z.url({ protocol: /^https$/ }).refine((value) => {
  if (!URL.canParse(value))
    return false
  const url = new URL(value)
  return url.href === `${url.origin}/`
}).transform(value => new URL(value).origin)

export const relayLoginSchema = z.strictObject({
  origin: relayOriginSchema,
  login: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{2,31}$/),
  password: z.string().min(12).max(128),
  invitation: z.string().trim().regex(/^[\w-]{43}$/).optional(),
})

const relayStatusSchema = z.strictObject({
  origin: z.string(),
  login: z.string(),
  state: z.enum(['paused', 'connecting', 'online', 'offline', 'expired']),
  tunnels: z.number().int().nonnegative(),
})
export type RelayStatus = z.infer<typeof relayStatusSchema>

export const privateNetworkChannelsSchema = z.strictObject({ lan: z.boolean(), tailscale: z.boolean(), relay: z.boolean() })
export type PrivateNetworkChannels = z.infer<typeof privateNetworkChannelsSchema>

export const privateNetworkStatusSchema = z.strictObject({
  enabled: z.boolean(),
  channels: privateNetworkChannelsSchema,
  state: z.enum(['disabled', 'listening', 'unavailable']),
  bindAddress: z.string().max(256).nullable(),
  port: z.number().int().min(0).max(65535).nullable(),
  endpoint: z.string().nullable(),
  endpoints: z.strictObject({ lan: z.string().nullable(), tailscale: z.string().nullable() }),
  spkiPin: privateNetworkPinSchema.nullable(),
  errorCode: z.enum(['CREDENTIAL_STORE_UNAVAILABLE', 'TLS_IDENTITY_UNAVAILABLE', 'ADDRESS_INVALID', 'ADDRESS_IN_USE', 'ADDRESS_UNAVAILABLE', 'LISTEN_FAILED']).nullable(),
  relay: relayStatusSchema.nullable().optional(),
})
const empty = z.object({}).strict()
const result = z.object({ ok: z.literal(true) }).strict()
export const privateNetworkManagement = {
  status: { method: 'privateNetwork.status', input: empty, response: privateNetworkStatusSchema },
  configure: { method: 'privateNetwork.configure', input: z.strictObject({ enabled: z.boolean(), channels: privateNetworkChannelsSchema.optional(), bindAddress: z.string().max(256).optional(), port: z.number().int().min(1).max(65535).optional() }), response: privateNetworkStatusSchema },
  relayLogin: { method: 'privateNetwork.relayLogin', input: relayLoginSchema, response: result },
  relayLogout: { method: 'privateNetwork.relayLogout', input: empty, response: result },
  issuePairing: { method: 'privateNetwork.issuePairing', input: empty, response: pairingQrSchema },
  pairingPin: { method: 'privateNetwork.pairingPin', input: z.strictObject({ ticketId: productIdSchema }), response: pairingPinSchema },
  cancelPairing: { method: 'privateNetwork.cancelPairing', input: z.object({ ticketId: productIdSchema.optional() }).strict(), response: result },
  devices: { method: 'privateNetwork.devices', input: empty, response: z.array(pairedDeviceSchema).max(256) },
  revoke: { method: 'privateNetwork.revoke', input: z.object({ deviceId: productIdSchema }).strict(), response: result },
  resetIdentity: { method: 'privateNetwork.resetIdentity', input: empty, response: privateNetworkStatusSchema },
} as const

export type PrivateNetworkManagementApi = {
  [K in keyof typeof privateNetworkManagement]: (input: z.input<(typeof privateNetworkManagement)[K]['input']>) => Promise<z.output<(typeof privateNetworkManagement)[K]['response']>>
}
export type PrivateNetworkStatus = z.infer<typeof privateNetworkStatusSchema>
export type PairedDevice = z.infer<typeof pairedDeviceSchema>
export type PairingCode = z.infer<typeof pairingQrSchema>
