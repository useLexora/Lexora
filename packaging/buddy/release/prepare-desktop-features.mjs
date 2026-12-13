import process from 'node:process'
import { writeError } from '../../shared/cli-output.mjs'
import { prepareNativeHost } from './native-host.mjs'
import { prepareSearchTools } from './search-tools.mjs'
import { prepareShellSandbox } from './shell-sandbox.mjs'

void Promise.all([prepareSearchTools(), prepareShellSandbox()]).then(() => {
  prepareNativeHost()
}).catch((error) => {
  writeError(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
