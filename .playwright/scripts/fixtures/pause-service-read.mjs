// Loaded only in the service process that the recovery test terminates.
// Hold a real read of the fixture file after open, before returning any data.
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import process from 'node:process'

const open = fs.open
const target = path.resolve('recovery.txt')
fs.open = async (file, flags, mode) => {
  const handle = await open(file, flags, mode)
  if (file === target && flags === (constants.O_RDONLY | constants.O_NONBLOCK)) {
    process.send({ type: 'fixture-read-open' })
    await new Promise(() => {})
  }
  return handle
}
syncBuiltinESMExports()
