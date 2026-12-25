import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inspectLinuxDirectory, inspectLinuxInstallation, inspectWslDirectory, prepareReleasedLinuxRuntime, prepareWslWorkspaceRuntime, probeWslIdentity, readLinuxFileBytes, resolveSshFileOwner, searchLinuxFiles, spawnLinuxFileService, spawnLinuxShellSupervisor, startWslFileService, statLinuxPath, verifyRuntimeProbe } from '../../apps/buddy/platform/linuxWorkspace/workspaceRuntime.ts'
import { importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from '../../apps/buddy/platform/linuxWorkspace/workspaceRuntimeDownload.ts'
import { fileEngineReady, terminalReady } from '../../apps/buddy/platform/native/workspaceProtocol.ts'
import { SshHostStore } from '../../apps/buddy/platform/ssh/sshHosts.ts'
import { probeSshWorkspace, sshCommand } from '../../apps/buddy/platform/ssh/sshTransport.ts'
import { RELEASES_API, REPOSITORY_URL } from '../../apps/buddy/shared/releases/repository.ts'
import { workspaceRuntimeArtifactName } from '../../apps/buddy/shared/releases/workspaceRuntime.ts'
import { writeOutput } from '../../packaging/shared/cli-output.mjs'

async function verifyHostDownload(directory, version, target, bytes, digest) {
  const name = workspaceRuntimeArtifactName(version, target)
  const tag = `v${version}`
  const api = `${RELEASES_API}/tags/${tag}`
  const url = `${REPOSITORY_URL}/releases/download/${tag}/${name}`
  const metadata = { draft: false, prerelease: version.includes('-beta.'), tag_name: tag, html_url: `${REPOSITORY_URL}/releases/tag/${tag}`, assets: [
    { name, state: 'uploaded', size: bytes.length, digest: `sha256:${digest}`, browser_download_url: url },
  ] }
  const requests = []
  const options = { directory, version, target, checksumDirectory: join(directory, 'trusted'), signal: AbortSignal.timeout(20_000) }
  let corrupt = true
  const get = async (requested) => {
    requests.push(requested)
    if (requested === api)
      return Response.json(metadata)
    assert.equal(requested, url)
    return new Response(corrupt ? bytes.subarray(0, 16) : bytes)
  }
  const download = await resolveWorkspaceRuntimeDownload({ ...options, get })
  assert.deepEqual(requests, [api])
  await assert.rejects(download.getArchive(), { kind: 'integrity' })
  corrupt = false
  const [first, second] = await Promise.all([download.getArchive(), download.getArchive()])
  assert.equal(first, second)
  assert.deepEqual(await readFile(first), bytes)
  await mkdir(options.checksumDirectory)
  await writeFile(join(options.checksumDirectory, `${name}.sha256`), `${digest}  ${name}\n`)
  for (const behavior of ['resume', 'ignore', 'invalid-range', 'wrong-bytes']) {
    await rm(first, { force: true })
    let attempts = 0
    const split = Math.floor(bytes.length / 2)
    const interrupted = await resolveWorkspaceRuntimeDownload({ ...options, get: async (requested, init) => {
      assert.equal(requested, url)
      assert.equal(new Headers(init.headers).get('accept-encoding'), 'identity')
      const range = new Headers(init.headers).get('range')
      attempts++
      if (attempts === 1) {
        assert.equal(range, null)
        let sent = false
        return new Response(new ReadableStream({
          pull(controller) {
            if (sent)
              return controller.error(new Error('Connection interrupted'))
            sent = true
            controller.enqueue(bytes.subarray(0, split))
          },
        }))
      }
      assert.equal(attempts, 2)
      assert.equal(range, `bytes=${split}-`)
      if (behavior === 'ignore')
        return new Response(bytes)
      const offset = behavior === 'invalid-range' ? split - 1 : split
      const body = behavior === 'wrong-bytes' ? Buffer.alloc(bytes.length - split) : bytes.subarray(split)
      return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } })
    } })
    if (behavior === 'invalid-range' || behavior === 'wrong-bytes') {
      await assert.rejects(interrupted.getArchive(), { kind: 'integrity' })
      await assert.rejects(readFile(first), { code: 'ENOENT' })
    }
    else {
      assert.deepEqual(await readFile(await interrupted.getArchive()), bytes)
    }
    assert.equal(attempts, 2)
  }
  await download.getArchive()
  const offline = await resolveWorkspaceRuntimeDownload({ ...options, get: async () => assert.fail('Unexpected network access during offline reuse') })
  assert.deepEqual(offline.release, { version, target, sha256: digest })
  assert.equal(await offline.getArchive(), first)
}

async function verifyOfflineImport(home, archive, version, target, bytes, digest) {
  const directory = join(home, 'offline-cache')
  const selected = join(home, '离线安装包.tar.gz')
  const checksumDirectory = join(home, 'trusted')
  const options = { directory, archive: selected, version, target, signal: AbortSignal.timeout(30_000) }
  const name = workspaceRuntimeArtifactName(version, target)
  await mkdir(checksumDirectory)
  await writeFile(join(checksumDirectory, `${name}.sha256`), `${digest}  ${name}\n`)
  await copyFile(archive, selected)
  await writeFile(`${selected}.sha256`, `${digest}  ${name}\n`)
  await assert.rejects(importWorkspaceRuntimeArchive({ ...options, checksumDirectory: join(home, 'missing') }), /WSL_LOCAL_VERIFICATION_UNAVAILABLE/)
  await writeFile(selected, bytes.subarray(1))
  await assert.rejects(importWorkspaceRuntimeArchive({ ...options, checksumDirectory }), /WSL_LOCAL_PACKAGE_INVALID/)
  assert.deepEqual(await readdir(directory), [])

  await copyFile(archive, selected)
  const imported = await importWorkspaceRuntimeArchive({ ...options, checksumDirectory })
  assert.deepEqual(imported.release, { version, target, sha256: digest })
  await writeFile(selected, Buffer.alloc(bytes.length))
  await assert.rejects(importWorkspaceRuntimeArchive({ ...options, checksumDirectory }), /WSL_LOCAL_PACKAGE_INVALID/)
  await rm(selected)
  const reused = await resolveWorkspaceRuntimeDownload({ ...options, checksumDirectory, get: async () => assert.fail('Offline import must survive restart without a request') })
  assert.deepEqual(reused.release, imported.release)
  const cached = await reused.getArchive()
  assert.equal(cached, await imported.getArchive())
  assert.deepEqual(await readFile(cached), bytes)
  return cached
}

async function verifyExternalChange(open, path, change) {
  const child = await open(AbortSignal.timeout(20_000))
  const lines = createInterface({ input: child.stdout })
  const closed = new Promise(resolve => child.once('close', resolve))
  child.once('error', () => lines.close())
  const frames = lines[Symbol.asyncIterator]()
  async function nextMatching(matches) {
    while (true) {
      const { done, value } = await frames.next()
      assert(!done, 'File service exited before sending the expected frame')
      const frame = JSON.parse(value)
      if (matches(frame))
        return frame
    }
  }
  try {
    fileEngineReady.parse(await nextMatching(frame => frame.event === 'ready'))
    child.stdin.write(`${JSON.stringify({ id: 1, command: { type: 'register', key: 'watched', path, watch: true } })}\n`)
    assert((await nextMatching(frame => frame.id === 1)).result)
    await change()
    await nextMatching(frame => frame.event === 'changed' && frame.roots.includes('watched'))
  }
  finally {
    lines.close()
    child.stdin.end()
    assert.equal(await closed, 0)
  }
}

async function verifyShell(open, cwd, home, uid, checkProxy = process.platform === 'linux') {
  const launch = { executionId: randomUUID(), dispatchId: randomUUID() }
  const child = open(JSON.stringify(launch))
  const closed = new Promise((resolve, reject) => {
    child.once('close', resolve)
    child.once('error', reject)
  })
  const output = []
  child.stdout.on('data', part => output.push(part))
  const lines = createInterface({ input: child.stderr })
  try {
    const diagnostics = lines[Symbol.asyncIterator]()
    let ready
    do {
      ready = (await diagnostics.next()).value
    } while (ready?.startsWith('wsl:'))
    const { type, protocol, identity } = JSON.parse(ready)
    assert.equal(type, 'ready')
    assert.equal(protocol, 2)
    assert.equal(identity.executionId, launch.executionId)
    assert.equal(identity.dispatchId, launch.dispatchId)
    assert.ok(identity.bootId)
    const request = {
      ...launch,
      cwd,
      wslEnvironment: true,
      shell: '/bin/bash',
      args: ['-c'],
      commandTransport: 'argv',
      command: 'set -eu\npwd -P\nid -u\necho "$HOME"\ntest ! -v UNRELATED_HOST_VALUE || exit 19\necho "子进程" >&2\nsleep 60 &\nexit 17',
      environment: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    }
    if (checkProxy)
      request.command = `test "$HTTPS_PROXY" = http://localhost:8080 && test "$NO_PROXY" = "example.test,localhost,127.0.0.1,::1" && test "$no_proxy" = "$NO_PROXY" || exit 18\n${request.command}`
    child.stdin.write(`${JSON.stringify(request)}\n`)
    assert.deepEqual(JSON.parse((await diagnostics.next()).value), { type: 'children_reaped', protocol: 1 })
    assert.deepEqual(JSON.parse((await diagnostics.next()).value), { type: 'released', protocol: 1 })
    assert.equal(await closed, 17)
    assert.equal(Buffer.concat(output).toString('utf8'), `${cwd}\n${uid}\n${home}\n子进程\n`)
  }
  finally {
    lines.close()
    child.stdin.end()
    await closed
  }
}

async function verifyTerminal(bootstrap, version, digest, uid, home, user, cwd) {
  const path = `${home}/user bin:/usr/bin:/bin`
  for (const locale of [undefined, 'C.UTF-8']) {
    const child = spawn('/bin/sh', ['-c', `umask 027\n${bootstrap}`, 'lexora-workspace-runtime', 'terminal', version, digest, uid, home, user, cwd], {
      cwd: '/',
      env: { HOME: home, SHELL: '/bin/sh', HISTFILE: '/dev/null', PATH: path, LC_ALL: locale },
      timeout: 15_000,
    })
    const closed = new Promise((resolve, reject) => {
      child.once('close', resolve)
      child.once('error', reject)
    })
    const stderr = []
    child.stderr.on('data', part => stderr.push(part))
    const lines = createInterface({ input: child.stdout })
    const frames = []
    try {
      for await (const line of lines) {
        const frame = JSON.parse(line)
        if (!frames.length) {
          terminalReady.parse(frame)
          const data = `test -t 0 && test -t 1 || exit 12; printf '\\n'; printf '%s\\n' "$(pwd -P)" "$(id -u)" "$HOME" "$SHELL" "$PATH" "\${LC_ALL-unset}" "$(umask)" "$(stty size)" "$TERM"; exit 23\r`
          child.stdin.write(`${JSON.stringify({ type: 'resize', cols: 93, rows: 31 })}\n${JSON.stringify({ type: 'input', data })}\n`)
        }
        frames.push(frame)
      }
      assert.equal(await closed, 0, Buffer.concat(stderr).toString('utf8'))
      assert.equal(stderr.length, 0)
      assert.deepEqual(frames.pop(), { type: 'exit', code: 23 })
      const output = Buffer.concat(frames.slice(1).map((frame) => {
        assert.equal(frame.type, 'data')
        return Buffer.from(frame.data, 'base64')
      })).toString('utf8').replaceAll('\r\n', '\n')
      assert(output.includes(['', cwd, uid, home, '/bin/sh', path, locale ?? 'unset', '0027', '31 93', 'xterm-256color', ''].join('\n')), output)
    }
    finally {
      lines.close()
      child.stdin.end()
      await closed
    }
  }
}

async function fileCommands(input, open) {
  const child = await open()
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  child.stdin.end(`${input.map((command, index) => JSON.stringify({ id: index + 1, command })).join('\n')}\n`)
  const parts = []
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(chunk))
  for await (const chunk of child.stdout)
    parts.push(chunk)
  assert.equal(await exit, 0, Buffer.concat(stderr).toString('utf8'))
  const [ready, ...results] = Buffer.concat(parts).toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  fileEngineReady.parse(ready)
  return results.filter(row => row.id)
}

async function verifySsh(archive, alias, bootstrap, version) {
  const directory = await mkdtemp(join(tmpdir(), 'lexora-ssh-check-'))
  const hosts = new SshHostStore(directory)
  const signal = AbortSignal.timeout(150_000)
  const profile = randomUUID()
  try {
    await hosts.requireConfigured(alias)
    const workspace = await probeSshWorkspace(alias, signal)
    const fixture = async (script, ...args) => {
      const call = sshCommand(workspace, script, args)
      return (await promisify(execFile)(call.binary, call.args, { env: call.env, timeout: 15_000 })).stdout.trim()
    }
    const target = await fixture('case "$(uname -m)" in x86_64) echo linux-x64 ;; aarch64) echo linux-arm64 ;; *) exit 9 ;; esac')
    const options = { workspace, directory, version, target, signal, bootstrap, developmentDirectory: dirname(resolve(archive)) }
    await importWorkspaceRuntimeArchive({ ...options, archive, checksumDirectory: options.developmentDirectory })
    const runtime = await prepareReleasedLinuxRuntime(options)
    const installed = await inspectLinuxInstallation(workspace, version, bootstrap, signal)
    assert.equal(installed.status, 'present')
    assert.ok(installed.candidates.some(candidate => candidate.sha256 === runtime.release.sha256))
    await hosts.update({ action: 'import', workspace })
    await hosts.authorize(workspace)
    const owners = [randomUUID(), randomUUID()]
    const resolveOwner = owner => resolveSshFileOwner(runtime, profile, owner, bootstrap, signal)
    const root = await fixture('mktemp -d /tmp/lexora-ssh-XXXXXXXX')
    assert.match(root, /^\/tmp\/lexora-ssh-[A-Za-z0-9]+$/)
    try {
      const filename = '预算 \'one two\' $.txt'
      const fullPath = `${root}/${filename}`
      assert.equal((await inspectLinuxDirectory(workspace, root, 0, bootstrap, signal)).path, root)
      await assert.rejects(statLinuxPath({ ...workspace, identity: '0'.repeat(64) }, root, bootstrap), { message: 'SSH_IDENTITY_CHANGED' })
      await assert.rejects(statLinuxPath({ ...workspace, uid: workspace.uid + 1 }, root, bootstrap), { message: 'SSH_IDENTITY_CHANGED' })
      await assert.rejects(statLinuxPath(workspace, fullPath, bootstrap), { message: 'FILE_NOT_FOUND' })
      const open = (lifetime = signal) => spawnLinuxFileService(runtime, profile, bootstrap, lifetime)
      const register = { type: 'register', key: 'workspace', path: root }
      const operationId = randomUUID()
      const request = { root: 'workspace', path: filename, operationId, action: { kind: 'createFile' } }
      const mutation = { type: 'mutate', request }
      assert.deepEqual(await Promise.all(owners.map(resolveOwner)), owners)
      assert.equal((await fileCommands([register, mutation], open))[1].result.status, 'applied')
      const claimed = await Promise.all(owners.map(resolveOwner))
      const winner = claimed.indexOf(profile)
      assert.notEqual(winner, -1)
      const separate = owners[1 - winner]
      assert.equal(claimed[1 - winner], separate)
      await verifyExternalChange(open, root, async () => {
        const create = { ...request, operationId: randomUUID(), path: 'parallel' }
        const results = await fileCommands([register, { type: 'query', operationId }, { type: 'mutate', request: create }], () => spawnLinuxFileService(runtime, separate, bootstrap, signal))
        assert.equal(results[1].result, null)
        assert.equal(results[2].result.status, 'applied')
      })
      assert.deepEqual(await Promise.all(owners.map(resolveOwner)), claimed)
      await fixture('printf retained > "$1"; ln -s /etc/hostname "$2/escape"; mkdir "$2/.ssh"; printf retained > "$2/.ssh/ignored.txt"', fullPath, root)
      const recovered = await fileCommands([register, { type: 'query', operationId }, mutation, { type: 'read', root: 'workspace', path: filename }], open)
      assert.equal(recovered[1].result.operationId, operationId)
      assert.equal(recovered[2].result.status, 'applied')
      assert.equal(recovered[3].result.text, 'retained')
      const metadata = await statLinuxPath(workspace, fullPath, bootstrap)
      assert.equal((await readLinuxFileBytes(runtime, bootstrap, root, fullPath, 128, signal, metadata)).toString(), 'retained')
      await assert.rejects(readLinuxFileBytes(runtime, bootstrap, root, `${root}/escape`, 128, signal, metadata))
      await assert.rejects(readLinuxFileBytes(runtime, bootstrap, root, fullPath, 128, signal, { ...metadata, identity: 'changed' }))
      const find = await searchLinuxFiles(runtime, bootstrap, root, root, { kind: 'find', pattern: '*.txt', limit: 10 }, signal)
      assert.deepEqual(find.entries, [filename])
      const grep = await searchLinuxFiles(runtime, bootstrap, root, root, { kind: 'grep', pattern: 'retained', glob: '*.txt', limit: 10 }, signal)
      assert.deepEqual(grep.entries, [`${filename}:1:retained`])
      await verifyShell(launch => spawnLinuxShellSupervisor({ runtime, workspace, bootstrap }, root, launch), root, workspace.home, workspace.uid, false)
      await hosts.update({ alias, action: 'disable' })
      await assert.rejects(hosts.authorize(workspace), { message: 'SSH_HOST_DISABLED' })
      writeOutput(`Verified OpenSSH discovery, enable/disable, identity, file transfer, symlink denial, search, offline operation recovery and supervised shell (${target})`)
    }
    finally {
      await fixture('rm -rf -- "$1"; shift; for id do rm -rf -- "$HOME/.local/share/lexora/workspace-runtime/state/$id"; done', root, profile, ...owners)
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function verifyWindows(archive, distributionId, script, version, digest, windowsFileReader) {
  assert(distributionId, 'Supply the registration ID of a WSL 2 test distribution')
  const signal = AbortSignal.timeout(180_000)
  const bootstrap = await readFile(script, 'utf8')
  const identity = await probeWslIdentity(distributionId, bootstrap, signal)
  const options = { identity, bootstrap, release: { version, target: identity.target, sha256: digest }, signal }
  const runtime = await prepareWslWorkspaceRuntime({ ...options, getArchive: async () => archive })
  const offline = await prepareWslWorkspaceRuntime({ ...options, getArchive: async () => assert.fail('Unexpected transfer during offline reuse') })
  assert.deepEqual(offline, runtime)
  const wsl = join(process.env.SystemRoot, 'System32', 'wsl.exe')
  const execute = promisify(execFile)
  const fixture = async (...args) => (await execute(wsl, ['--distribution-id', `{${identity.distribution.id}}`, '--cd', '/', '--exec', ...args], { timeout: 30_000 })).stdout.trim()
  const workspace = await fixture('/bin/sh', '-c', 'exec mktemp -d /tmp/lexora-wsl-XXXXXXXX')
  assert.match(workspace, /^\/tmp\/lexora-wsl-[a-zA-Z0-9]+$/)
  const profile = randomUUID()
  const commands = (input, open = () => startWslFileService(runtime, profile, bootstrap, signal)) => fileCommands(input, open)
  try {
    const { workspace: binding } = await inspectWslDirectory(identity.distribution, identity.uid, workspace, null, bootstrap, signal)
    await assert.rejects(statLinuxPath(binding, `${workspace}/missing.txt`, bootstrap), { message: 'FILE_NOT_FOUND' })
    await verifyShell(launch => spawnLinuxShellSupervisor({ runtime, workspace: binding, bootstrap }, workspace, launch), workspace, binding.home, identity.uid)
    const register = { type: 'register', key: 'workspace', path: workspace }
    const operationId = randomUUID()
    const filename = '预算 \'one two\'.txt'
    const create = { type: 'mutate', request: { root: 'workspace', path: filename, operationId, action: { kind: 'createFile' } } }
    assert.equal((await commands([register, create]))[1].result.status, 'applied')
    await fixture('/bin/sh', '-c', 'printf retained > "$1"', 'fixture', `${workspace}/${filename}`)
    const recovered = await commands([register, { type: 'query', operationId }, create, { type: 'read', root: 'workspace', path: filename }])
    assert.equal(recovered[1].result.operationId, operationId)
    assert.equal(recovered[2].result.status, 'applied')
    assert.equal(recovered[3].result.text, 'retained')
    if (windowsFileReader) {
      const journal = await mkdtemp(join(tmpdir(), 'lexora-wsl-unc-'))
      const unc = `\\\\wsl.localhost\\${identity.distribution.name}${workspace.replaceAll('/', '\\')}`
      const onWindows = () => spawn(resolve(windowsFileReader), ['--serve', journal], { windowsHide: true, signal, stdio: 'pipe' })
      const mutate = (path, action) => ({ type: 'mutate', request: { root: 'workspace', path, action, operationId: randomUUID() } })
      try {
        await verifyExternalChange(
          watchSignal => spawn(resolve(windowsFileReader), ['--serve', journal], { windowsHide: true, signal: watchSignal, stdio: 'pipe' }),
          unc,
          () => fixture('/bin/sh', '-c', 'touch "$1/created-in-linux"', 'fixture', workspace),
        )
        const original = await fixture('/bin/sh', '-c', 'stat -c %a "$1"', 'fixture', `${workspace}/${filename}`)
        const uncRegister = { ...register, path: unc, watch: true }
        const rows = await commands([
          uncRegister,
          { type: 'list', root: 'workspace', path: '' },
          mutate('source', { kind: 'createDirectory' }),
          mutate('source/test.txt', { kind: 'write', text: 'copied' }),
          { type: 'list', root: 'workspace', path: 'source' },
          mutate('source', { kind: 'copy', destinationRoot: 'workspace', destination: 'copy' }),
          mutate('source', { kind: 'rename', destination: 'renamed' }),
          { type: 'read', root: 'workspace', path: 'copy/test.txt' },
          mutate(filename, { kind: 'write', expected: recovered[3].result.etag, text: 'update' }),
        ], onWindows)
        assert(rows[1].result.entries.some(entry => entry.name === filename))
        for (const index of [2, 3, 5, 6])
          assert.equal(rows[index].result.status, 'applied')
        assert.equal(rows[7].result.text, 'copied')
        const save = rows[8].result
        assert(['applied', 'not-applied'].includes(save.status))
        if (save.status === 'not-applied')
          assert.equal(save.error, 'FILE_UNSUPPORTED')
        assert.equal(await fixture('/bin/cat', `${workspace}/${filename}`), save.status === 'applied' ? 'update' : 'retained')
        assert.equal(await fixture('/bin/sh', '-c', 'stat -c %a "$1"', 'fixture', `${workspace}/${filename}`), original)
      }
      finally {
        await rm(journal, { recursive: true, force: true })
      }
    }
    const mounted = await mkdtemp(join(tmpdir(), 'lexora-wsl-drive-'))
    try {
      const linuxPath = await fixture('/bin/sh', '-c', 'p=$(wslpath -u "$1") && [ -d "$p" ] && printf %s "$p" || true', 'fixture', mounted)
      if (linuxPath) {
        await verifyExternalChange(
          watchSignal => startWslFileService(runtime, profile, bootstrap, watchSignal),
          linuxPath,
          () => writeFile(join(mounted, 'created-in-windows'), 'external change'),
        )
      }
    }
    finally {
      await rm(mounted, { recursive: true, force: true })
    }
    writeOutput(`Verified Windows to WSL shell, file service, offline reuse and operation recovery (${identity.target}, UID ${identity.uid})`)
  }
  finally {
    await fixture('/bin/sh', '-c', 'test "$(id -u)" = "$1" && rm -rf -- "$2" "$HOME/.local/share/lexora/workspace-runtime/state/$3"', 'fixture', String(identity.uid), workspace, profile)
  }
}

async function main() {
  const [archive, distributionId, windowsFileReader] = process.argv.slice(2)
  assert(archive, 'Supply a Linux workspace runtime archive')
  const { version } = JSON.parse(await readFile(new URL('../../apps/buddy/buddy.version.json', import.meta.url), 'utf8'))
  const script = fileURLToPath(new URL('../../apps/buddy/platform/linuxWorkspace/workspace-runtime.sh', import.meta.url))
  if (distributionId === '--ssh')
    return verifySsh(archive, windowsFileReader, await readFile(script, 'utf8'), version)
  const bytes = await readFile(archive)
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (process.platform === 'win32')
    return verifyWindows(archive, distributionId, script, version, digest, windowsFileReader)
  assert.equal(process.platform, 'linux', 'Run the archive check on Linux or the WSL transport check on Windows')
  const home = await mkdtemp(join(tmpdir(), 'lexora-workspace-runtime-'))
  const workspace = join(home, '项目 \'one two\'')
  const profileId = randomUUID()
  const uid = String(process.getuid())

  function run(action, { input, args = [], sha256 = digest, expectedUid = uid, status = 0, stderr, env, activate = true } = {}) {
    const parameters = action === 'inventory' ? [expectedUid, userInfo().username, home, ...args] : action === 'metadata' ? [expectedUid, ...args] : [version, sha256, expectedUid, ...args]
    if (action === 'install') {
      parameters.push(String(input.length))
      if (activate)
        input = Buffer.concat([input, Buffer.from('activate\n')])
    }
    const result = spawnSync('/bin/sh', [script, action, ...parameters], { input, encoding: 'utf8', env: { HOME: home, ...env }, timeout: 15_000 })
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stderr)
    if (stderr !== undefined)
      assert.equal(result.stderr, `${stderr}\n`)
    if (!status && (action === 'check' || action === 'install'))
      verifyRuntimeProbe(result.stdout, { target: `linux-${process.arch}`, uid: Number(uid) })
    return result.stdout
  }

  function commands(requests) {
    const input = requests.map((command, id) => JSON.stringify({ id: id + 1, command })).join('\n')
    const output = run('files', { args: [profileId], input: `${input}\n` })
    const [ready, ...frames] = output.trimEnd().split('\n').map(line => JSON.parse(line))
    fileEngineReady.parse(ready)
    return frames.filter(frame => frame.id)
  }

  try {
    const fixtureVersion = '0.0.0-beta.1'
    const target = `linux-${process.arch}`
    const name = workspaceRuntimeArtifactName(version, target)
    assert.equal(await readFile(`${archive}.sha256`, 'utf8'), `${digest}  ${name}\n`)
    await verifyHostDownload(join(home, 'host-cache'), fixtureVersion, target, bytes, digest)
    const imported = await verifyOfflineImport(home, archive, fixtureVersion, target, bytes, digest)
    await mkdir(workspace)
    assert.equal(run('inventory'), `${target}\n`)
    run('inventory', { expectedUid: String(Number(uid) + 1), status: 7 })
    run('check', { status: 3 })
    run('install', { input: bytes.subarray(0, bytes.length / 2), status: 1 })
    run('check', { status: 3 })
    run('install', { input: bytes, activate: false, status: 1, stderr: 'WORKSPACE_PROTOCOL_INVALID' })
    run('check', { status: 3 })
    run('install', { input: await readFile(imported) })
    assert.equal(run('inventory'), `${target}\n${version} ${digest}\n`)
    run('check')
    assert.equal(run('metadata', { args: [join(workspace, 'missing.txt')], status: 8 }), 'WORKSPACE_PATH_NOT_FOUND')
    const shellArgs = [home, userInfo().username, workspace]
    const wrongUid = String(Number(uid) + 1)
    const alias = join(home, 'alias')
    await symlink(workspace, alias)
    function rejectTerminal(stderr, options) {
      assert.equal(run('terminal', { args: shellArgs, status: 1, stderr, ...options }), '')
    }
    rejectTerminal('WSL_WORKSPACE_USER_CHANGED', { expectedUid: wrongUid })
    rejectTerminal('WSL_WORKSPACE_USER_CHANGED', { env: { HOME: `${home}/other` } })
    rejectTerminal('WSL_WORKSPACE_USER_CHANGED', { args: [home, 'wrong-user', workspace] })
    rejectTerminal('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE', { args: [home, shellArgs[1], alias] })
    rejectTerminal('WSL_TERMINAL_UNAVAILABLE', { env: { SHELL: `${home}/missing` } })
    await verifyTerminal(await readFile(script, 'utf8'), version, digest, uid, ...shellArgs)
    const expectMissingBash = process.env.LEXORA_VERIFY_NO_BASH === '1'
    if (expectMissingBash) {
      assert.equal(run('shell', { args: [...shellArgs, '{}'], status: 1, stderr: 'WSL_BASH_UNAVAILABLE' }), '')
    }
    else {
      await verifyShell(launch => spawn('/bin/sh', [script, 'shell', version, digest, uid, ...shellArgs, launch], {
        env: { HOME: home, HTTPS_PROXY: 'http://localhost:8080', NO_PROXY: 'example.test', UNRELATED_HOST_VALUE: 'private' },
        timeout: 15_000,
      }), workspace, home, uid)
    }
    run('shell', { args: [home, 'wrong-user', workspace, '{}'], status: 1, stderr: 'WSL_WORKSPACE_USER_CHANGED' })
    const base = join(home, '.local/share/lexora/workspace-runtime')
    if (uid !== '0') {
      const state = join(base, 'state')
      await chmod(state, 0o500)
      try {
        assert.equal(run('check', { status: 5 }), 'WORKSPACE_STORAGE_UNWRITABLE\n')
      }
      finally {
        await chmod(state, 0o700)
      }
      run('check')
    }
    assert.equal(run('files', { expectedUid: wrongUid, args: [profileId], status: 7 }), 'WORKSPACE_USER_CHANGED')
    const register = { type: 'register', key: 'workspace', path: workspace }
    const operationId = randomUUID()
    const mutate = { type: 'mutate', request: { root: 'workspace', path: 'note.txt', operationId, action: { kind: 'createFile' } } }
    const applied = commands([register, mutate])
    assert.equal(applied[1].result.status, 'applied')
    const nested = join(workspace, 'src/dev/sys/proc')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'sample.txt'), 'searchable')
    assert.equal(run('find', { args: [workspace, workspace, 'sample.txt'] }), './src/dev/sys/proc/sample.txt\0')
    assert.equal(run('grep', { args: [workspace, workspace, 'searchable', '*.txt', '1', '0', '0'] }), './src/dev/sys/proc/sample.txt:1:searchable\n')
    await writeFile(join(workspace, 'note.txt'), 'retained')
    const reconnected = commands([register, { type: 'query', operationId }, mutate, { type: 'read', root: 'workspace', path: 'note.txt' }])
    assert.equal(reconnected[1].result.operationId, operationId)
    assert.equal(reconnected[2].result.status, 'applied')
    assert.equal(reconnected[3].result.text, 'retained')
    const escaped = commands([register, { type: 'read', root: 'workspace', path: '../outside' }])
    assert.ok(escaped[1].error)
    const installed = join(base, 'versions', digest)
    const original = await stat(installed)
    run('install', { input: bytes })
    assert.equal((await stat(installed)).ino, original.ino)
    await writeFile(join(installed, 'lexora-buddy-terminal'), 'damaged')
    run('install', { input: bytes })
    assert.notEqual((await stat(installed)).ino, original.ino)
    for (const binary of ['lexora-buddy-process-control', 'lexora-buddy-terminal', 'search-tools/rg']) {
      await chmod(join(installed, binary), 0o600)
      assert.equal(run('check', { status: 4 }), 'WORKSPACE_RUNTIME_DAMAGED\n')
      rejectTerminal('WSL_RUNTIME_DAMAGED')
      run('install', { input: bytes })
    }
    const binary = join(installed, 'lexora-buddy-terminal')
    await rm(join(installed, 'files.sha256'))
    run('check')
    await rm(binary)
    await symlink('/bin/true', binary)
    rejectTerminal('WSL_RUNTIME_DAMAGED')
    run('check', { status: 4 })
    run('install', { input: bytes })
    await chmod(binary, 0o777)
    run('check', { status: 4 })
    run('install', { input: bytes })
    run('check')
    assert.equal(commands([register, { type: 'query', operationId }])[1].result.status, 'applied')
    writeOutput(`Verified host download, offline package import, Linux install, interactive terminal, ${expectMissingBash ? 'missing Bash rejection' : 'supervised shell'}, offline reuse, repair and file recovery (${bytes.length} bytes)`)
  }
  finally {
    await rm(home, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
