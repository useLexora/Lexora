import { z } from 'zod'

export const manualAliasSchema = z.string().regex(/^manual:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
export const sshNameSchema = z.string().trim().regex(/^[\p{L}\p{N}_. -]{1,36}$/u)
export const sshAddressSchema = z.string().trim().max(253).transform((value) => {
  const host = value.toLowerCase()
  return host.startsWith('[') && host.endsWith(']') && host.includes(':') ? host.slice(1, -1) : host
}).refine((host) => {
  if (host.includes(':'))
    return z.ipv6().safeParse(host).success && !host.includes('%')
  if (/^[\d.]+$/.test(host))
    return z.ipv4().safeParse(host).success
  return host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))
})
export const sshUserSchema = z.string().trim().max(48).regex(/^[a-z_]([\w.-]*)$/i)
export const sshEndpointSchema = z.object({
  hostname: sshAddressSchema,
  port: z.number().int().min(1).max(65535),
  user: sshUserSchema,
}).strict()
export const manualSshSchema = sshEndpointSchema.extend({ name: sshNameSchema })
export type ManualSshHost = z.infer<typeof manualSshSchema>
export const sshKeySchema = z.object({
  type: z.enum(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa']),
  data: z.base64().min(32).max(8192),
}).strict()
export type SshHostKey = z.infer<typeof sshKeySchema>
export const sshPasswordSchema = z.string().min(1).refine(value => !/[\0\r\n]/.test(value) && new TextEncoder().encode(value).length <= 1023)
export const sshProtectionSchema = z.object({ passphrase: z.string().min(8).max(256), create: z.boolean() }).strict()
export type SshProtection = z.infer<typeof sshProtectionSchema>
export const sshPasswordChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), alias: manualAliasSchema, password: sshPasswordSchema, protection: sshProtectionSchema }).strict(),
  z.object({ action: z.literal('delete'), alias: manualAliasSchema, protection: sshProtectionSchema }).strict(),
  z.object({ action: z.literal('rename'), alias: manualAliasSchema, name: sshNameSchema }).strict(),
])
export type SshPasswordChange = z.infer<typeof sshPasswordChangeSchema>
export type SshManagementError = 'invalid' | 'locked' | 'unavailable' | 'duplicate' | 'invalidInput' | 'saveFailed' | 'unconfirmed'
export const sshSecretIdSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const sshSecretRequest = 'host.ssh.password'
export const sshSecretAvailable = 'host.ssh.available'

export function sshAddress(host: Pick<ManualSshHost, 'hostname' | 'port' | 'user'>) {
  const address = host.hostname.includes(':') ? `[${host.hostname}]` : host.hostname
  return `${host.user}@${address}${host.port === 22 ? '' : `:${host.port}`}`
}
