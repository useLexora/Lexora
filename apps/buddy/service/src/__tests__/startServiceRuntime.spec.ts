import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, vi } from 'vitest'
import { SqliteRunEventLog } from '../events/SqliteRunEventLog'
import { RuntimeNetwork } from '../network/runtimeNetwork'
import { createRpcRuntimePlatform } from '../platform/createRpcRuntimePlatform'
import { createServiceConnection } from '../rpc/__tests__/serviceConnectionHarness'
import { RuntimeRollbackError } from '../RuntimeRollbackError'
import { startServiceRuntime } from '../startServiceRuntime'
import * as storage from '../storage/database'

it.each([false, true])('distinguishes startup failure from incomplete SQLite rollback (close failed: %s)', async (failClose) => {
  const buddyHome = join(await createTemporaryDirectory('lexora-runtime-rollback-'), 'buddy')
  const connection = createServiceConnection()
  const startup = Object.assign(new Error('event replay failed'), { code: 'EIO' })
  const open = storage.openBuddySqliteDatabase
  let database: DatabaseSync | undefined
  vi.spyOn(RuntimeNetwork.prototype, 'replace').mockResolvedValue(undefined)
  vi.spyOn(SqliteRunEventLog.prototype, 'recoverAll').mockRejectedValueOnce(startup)
  vi.spyOn(storage, 'openBuddySqliteDatabase').mockImplementationOnce((options) => {
    database = open(options)
    if (failClose)
      vi.spyOn(database, 'close').mockImplementationOnce(() => { throw new Error('close failed') })
    return database
  })
  try {
    const starting = startServiceRuntime({
      buddyHome,
      storageAuthority: 'sqlite',
      builtinSkillsDirectories: [],
      proxy: { httpProxy: '', httpsProxy: '', noProxy: '' },
      platform: createRpcRuntimePlatform(connection.server),
      onFatalFailure: () => {},
      notify: () => {},
    })
    if (failClose) {
      await expect(starting).rejects.toBeInstanceOf(RuntimeRollbackError)
      await expect(starting).rejects.toMatchObject({ cause: startup, errors: [startup, expect.any(AggregateError)] })
    }
    else {
      await expect(starting).rejects.toBe(startup)
    }
    expect(database?.isOpen).toBe(failClose)
  }
  finally {
    vi.restoreAllMocks()
    if (database?.isOpen)
      database.close()
    connection.close()
  }
})
