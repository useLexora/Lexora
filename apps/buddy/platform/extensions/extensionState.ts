import type { ExtensionMetadata } from '../../shared/extensions/extensionManifest'
import { z } from 'zod'
import { extensionSourceSchema } from '../../shared/extensions/extensionCatalog'
import { extensionIdSchema, extensionManifestSchema } from '../../shared/extensions/extensionManifest'
import { extensionScheduleSchema } from '../../shared/extensions/extensionSchedule'
import { fileOpeningChoiceSchema, fileOpeningDefaultsSchema, fileOpeningExtensionSchema } from '../../shared/files/fileOpening'

const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/)
export { extensionSourceSchema } from '../../shared/extensions/extensionCatalog'
export const extensionPackageSchema = z.object({ manifest: extensionManifestSchema, revision: revisionSchema, hashes: z.record(z.string(), revisionSchema), source: extensionSourceSchema.nullable().default(null) }).strict()
export const fileOpeningRevisionSchema = z.record(fileOpeningExtensionSchema, z.object({ inline: z.number().int().nonnegative().optional(), standalone: z.number().int().nonnegative().optional() }).strict())
const reviewedFileOpeningSchema = z.object({ choice: fileOpeningChoiceSchema, revision: z.number().int().nonnegative() }).strict()
export type ReviewedFileOpening = z.infer<typeof reviewedFileOpeningSchema>
const recordSchema = z.object({ current: extensionPackageSchema, pending: extensionPackageSchema.nullable(), enabled: z.boolean(), development: z.boolean(), pendingFileOpeners: z.array(reviewedFileOpeningSchema).max(4096).default([]) }).strict()
export const extensionIndexSchema = z.object({ version: z.literal(1), installed: z.record(extensionIdSchema, recordSchema), fileOpeningDefaults: fileOpeningDefaultsSchema.default({}), fileOpeningRevisions: fileOpeningRevisionSchema.default({}) }).strict()
export const storedPackageSchema = extensionPackageSchema.extend({ manifest: z.unknown() })
export const storedRecordSchema = recordSchema.extend({ current: storedPackageSchema, pending: storedPackageSchema.nullable(), subagentBindings: z.unknown().optional(), pendingSubagentBindings: z.unknown().optional() }).transform(({ subagentBindings: _subagentBindings, pendingSubagentBindings: _pendingSubagentBindings, ...record }) => record)
export const storedIndexSchema = extensionIndexSchema.extend({ installed: z.record(extensionIdSchema, storedRecordSchema) })
export const extensionJobSchema = extensionScheduleSchema.extend({ extensionId: extensionIdSchema })
export const extensionScheduleStateSchema = z.object({ version: z.literal(1), jobs: z.array(extensionJobSchema).max(512) }).strict()
const installedPermissions = z.object({ permissions: z.looseObject({ repositoryWrite: z.boolean().optional(), data: z.array(z.string()).optional() }) })

type StoredPackage = z.infer<typeof storedPackageSchema>

export function readInstalledPackage(pkg: StoredPackage, metadata: ExtensionMetadata) {
  const parsed = installedPermissions.safeParse(pkg.manifest)
  if (parsed.success && metadata.schemaVersion === 1 && metadata.apiVersion <= 5) {
    const { repositoryWrite, ...permissions } = parsed.data.permissions
    if (repositoryWrite || permissions.data?.some(name => name === 'repository.changes' || name === 'repository.history')) {
      const manifest = extensionManifestSchema.parse({ ...metadata, executionScope: 'desktop', contributes: {} })
      return { success: true, data: { ...pkg, manifest: { ...manifest, retired: true }, retiredManifest: pkg.manifest } } as const
    }
    if (repositoryWrite === false)
      return extensionPackageSchema.safeParse({ ...pkg, manifest: { ...pkg.manifest as object, permissions } })
  }
  return extensionPackageSchema.safeParse(pkg)
}

export function persistInstalledPackage(pkg: ExtensionPackage): StoredPackage {
  if (!('retiredManifest' in pkg))
    return pkg
  const { retiredManifest, ...original } = pkg
  return { ...original, manifest: retiredManifest }
}

export type ExtensionPackage = z.infer<typeof extensionPackageSchema>
export type InstalledExtension = z.infer<typeof recordSchema>
