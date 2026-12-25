import { join } from 'node:path'
import { openBuddySqliteDatabase } from '../../../apps/buddy/service/src/storage/database'

export function prepareProductProfile(profileRoot: string) {
  openBuddySqliteDatabase({ databasePath: join(profileRoot, 'buddy/buddy.sqlite3') }).close()
}

export { ProductOutboxStore } from '../../../apps/buddy/electron/main/productProtocol/ProductOutboxStore'
export { resolveBuddyProcessControl, resolveBuddySession } from '../../../apps/buddy/platform/native/nativeHost'
export { SessionServiceRegistration } from '../../../apps/buddy/platform/service/SessionServiceRegistration'

export { openBuddySqliteDatabase } from '../../../apps/buddy/service/src/storage/database'

export { activatePersistenceCandidate } from '../../../apps/buddy/service/src/storage/persistenceMigration/activatePersistenceCandidate'

export { importPersistenceCandidate } from '../../../apps/buddy/service/src/storage/persistenceMigration/importPersistenceCandidate'

export { relocateStructuredPaths } from '../../../apps/buddy/service/src/storage/relocateProfileReferences'
