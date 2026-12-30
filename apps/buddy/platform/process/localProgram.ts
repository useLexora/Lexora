import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { isWindows } from '../../shared/platform/identifiers'
import { workspaceProgramNameSchema } from '../../shared/spaces/workspaceProgram'
import { containsCanonicalPath, filePaths } from '../filesystem/filePaths'

const windows = isWindows(process.platform)

export async function resolveLocalProgram(program: string, options: {
  executable?: string
  excludedRoots: readonly string[]
  includePath?: boolean
  signal?: AbortSignal
}) {
  const { executable, signal } = options
  const roots = [...new Set(options.excludedRoots.map(filePaths.sensitiveKey))]
  const allowed = (path: string) => (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path))
    && !roots.some(root => containsCanonicalPath(root, filePaths.sensitiveKey(path)))
  const name = windows ? `${program}.exe` : program
  if (!workspaceProgramNameSchema.safeParse(program).success
    || (executable !== undefined && (!allowed(executable) || filePaths.sensitiveKey(basename(executable)) !== name || executable.includes('\0')))) {
    return 'invalid' as const
  }

  const directories = new Set<string>()
  if (executable === undefined || options.includePath) {
    for (const path of (process.env.PATH ?? '').split(delimiter)) {
      signal?.throwIfAborted()
      if (!allowed(path))
        continue
      const directory = await realpath(path).catch(() => undefined)
      if (directory && !directory.includes(delimiter) && allowed(directory))
        directories.add(directory)
    }
  }
  const candidates = executable === undefined ? [...directories].map(directory => join(directory, name)) : [executable]
  for (const candidate of candidates) {
    signal?.throwIfAborted()
    const file = await realpath(candidate).catch(() => undefined)
    if (!file || !allowed(file))
      continue
    if (!(await stat(file).catch(() => undefined))?.isFile() || !await access(file, constants.X_OK).then(() => true, () => false))
      continue
    return { file, searchPath: [...directories].join(delimiter) || undefined }
  }
}
