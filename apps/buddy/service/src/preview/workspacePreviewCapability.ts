import type { BuddyExecutionProfile } from '../../../shared/permissions/executionProfile'
import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import { posix } from 'node:path'
import { aborted } from 'node:util'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { containsPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { linuxWorkspaceKey, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { linuxWorkspaceFailure } from '../spaces/linuxWorkspaceFailure'
import { createLinuxPreviewTarget, PREVIEW_SECONDS } from './linuxPreviewTarget'
import { createPreviewBridge } from './previewBridge'

const name = 'lexora_workspace_preview'
const parameters = Type.Object({
  action: Type.Union([Type.Literal('open'), Type.Literal('serve'), Type.Literal('close')]),
  port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535, description: 'open only. Existing HTTP service listening on the Linux target at 127.0.0.1, owned by the workspace user.' })),
  directory: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: 'serve only. Static site directory under the Linux workspace, e.g. dist or . for the workspace root. No hidden paths or symlinks.' })),
}, { additionalProperties: false })

type Preview = { action: 'serve', cwd: string } | { action: 'open', cwd: string, port: number }

interface Options {
  workspace: LinuxSessionWorkspace
  getRunContext: () => BuddyExtensionRunContext | undefined
  getProfile: () => BuddyExecutionProfile
  signal: AbortSignal
}

interface Lease {
  run: BuddyExtensionRunContext
  signal: AbortSignal
  revoke: () => void
  release: () => Promise<void>
}

export function createWorkspacePreviewCapability(options: Options): BuddyCapability & { revoke: () => void } {
  const { workspace, getRunContext, getProfile } = options
  const environment = { ...workspace.environment }
  const { user, uid, cwd } = environment
  const label = 'alias' in environment ? `SSH ${user}@${environment.alias}` : `WSL ${user}@${environment.distributionName}`
  let active: Lease | undefined
  let disposed = false

  function parse(input: unknown): Preview | { action: 'close' } | undefined {
    if (!Check(parameters, input))
      return
    const { action, port, directory } = input
    if (action === 'close' && port === undefined && directory === undefined)
      return { action }
    if (action === 'open' && port !== undefined && directory === undefined)
      return { action, cwd, port }
    if (action !== 'serve' || port !== undefined || !directory || /[\\:\p{Cc}]/u.test(directory))
      return
    if (directory !== '.' && directory.split('/').some(segment => !segment || segment.startsWith('.')))
      return
    const root = posix.join(cwd, directory)
    if (!containsPrivateLinuxPath(environment, root))
      return { action, cwd: root }
  }

  async function start(run: BuddyExtensionRunContext, request: Preview, toolSignal?: AbortSignal) {
    if (active?.signal.aborted)
      await active.release()
    const profile = getProfile()
    if (profile === 'read_only')
      throw new Error('READ_ONLY_PROFILE')
    if (!run.onRelease || run !== getRunContext() || disposed)
      throw new Error('PREVIEW_RUN_UNAVAILABLE')
    if (active)
      throw new Error('PREVIEW_ALREADY_OPEN: Close the active preview before opening another.')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, run.signal, options.signal])
    signal.throwIfAborted()
    toolSignal?.throwIfAborted()
    const revoke = () => controller.abort()
    const drained = Promise.withResolvers<Error | undefined>()
    const lease: Lease = { run, signal, revoke, release }
    active = lease
    run.onRelease.add(release)

    async function release() {
      revoke()
      const failure = await drained.promise
      if (failure && active === lease) {
        detach()
        throw failure
      }
    }

    function detach() {
      run.onRelease?.delete(release)
      if (active === lease)
        active = undefined
    }

    let connection: AbortSignal | undefined
    const disconnect = () => controller.abort(connection?.reason)
    let target: ReturnType<typeof createLinuxPreviewTarget> | undefined
    let bridge: ReturnType<typeof createPreviewBridge> | undefined
    const startup = setTimeout(revoke, 30_000).unref()
    const expiry = setTimeout(revoke, PREVIEW_SECONDS * 1000).unref()
    const assertCurrent = () => {
      if (active !== lease || run !== getRunContext() || profile !== getProfile())
        revoke()
      signal.throwIfAborted()
    }
    signal.addEventListener('abort', () => {
      clearTimeout(expiry)
      clearTimeout(startup)
      connection?.removeEventListener('abort', disconnect)
      void Promise.allSettled([bridge?.close(), target?.drain()]).then((results) => {
        const failure = results.find(result => result.status === 'rejected')
        if (failure)
          run.cleanupDegraded = true
        else
          detach()
        drained.resolve(failure && new Error('PREVIEW_RELEASE_UNCONFIRMED', { cause: failure.reason }))
      })
    }, { once: true })
    toolSignal?.addEventListener('abort', revoke, { once: true })
    try {
      const linux = await Promise.race([workspace.shellTarget(), aborted(signal, lease)])
      assertCurrent()
      connection = linux?.signal
      if (!linux || !connection)
        throw new Error('WORKSPACE_CONNECTION_FAILED')
      if (!sameLinuxWorkspace(environment, linux.workspace))
        throw new Error('WORKSPACE_IDENTITY_CHANGED')
      connection.throwIfAborted()
      connection.addEventListener('abort', disconnect, { once: true })
      target = createLinuxPreviewTarget({ linux, cwd: request.cwd, signal, assertCurrent, revoke: reason => controller.abort(reason) })
      const load = await target.open(request.action === 'open' ? request.port : undefined)
      assertCurrent()
      bridge = createPreviewBridge(load, signal, revoke)
      const url = await bridge.ready
      assertCurrent()
      return url
    }
    catch (error) {
      await release()
      const code = linuxWorkspaceFailure(error) ?? (error instanceof BuddyServiceError && error.code === 'DIRECTORY_NOT_AUTHORIZED' ? error.code : undefined)
      if (code)
        throw new Error(code, { cause: error })
      throw error
    }
    finally {
      clearTimeout(startup)
      toolSignal?.removeEventListener('abort', revoke)
    }
  }

  return {
    revoke: () => active?.revoke(),
    async dispose() {
      disposed = true
      await active?.release()
    },
    disclosure: [{
      source: { kind: 'builtin', id: 'workspace', title: 'Linux workspace preview' },
      exposure: 'direct',
      keywords: 'SSH WSL HTTP localhost browser preview development server 工作区 浏览器 服务 预览',
      tools: [{ name }],
      available: () => getProfile() !== 'read_only',
    }],
    classify(event) {
      if (event.toolName !== name)
        return null
      const request = parse(event.input)
      if (!request)
        return { blocked: true, reason: 'VALIDATION_FAILED' }
      if (request.action === 'close')
        return { access: 'read' }
      const run = getRunContext()
      const profile = getProfile()
      if (profile === 'read_only')
        return { blocked: true, reason: 'READ_ONLY_PROFILE' }
      const scope = request.action === 'open' ? `访问目标服务 http://127.0.0.1:${request.port}` : `托管静态目录 ${JSON.stringify(request.cwd)}`
      return {
        access: 'interaction',
        forceAsk: true,
        requireApproval: true,
        approval: {
          summary: `${label} (UID ${uid})：${scope}，允许本机回环浏览器预览全部路径（GET/HEAD，仅本轮，最长 10 分钟）`,
          reuse: { operation: [name, linuxWorkspaceKey(environment), workspace.binding, request] },
        },
        validateBeforeExecution: async () => !disposed && run?.onRelease && run === getRunContext() && !run.signal.aborted && !options.signal.aborted && profile === getProfile()
          ? null
          : { blocked: true, reason: 'PREVIEW_RUN_UNAVAILABLE' },
      }
    },
    extension: {
      name: 'lexora-workspace-preview',
      factory(pi) {
        pi.registerTool<typeof parameters, { action: Preview['action'] | 'close', url?: string }>({
          name,
          label: 'Workspace preview',
          description: 'Create one temporary Core browser URL for this Linux workspace. open + port attaches to an existing target HTTP service. serve + directory hosts static web assets (use index.html and relative paths) without running project code on the target. close stops this turn’s preview, not existing services. Use the returned URL unchanged; localhost is never translated. Requires target /usr/bin/python3. GET/HEAD only, 8 MiB per response; no upstream redirects, credentials, external subresources, WebSockets or HMR. Expires at turn end or after 10 minutes.',
          parameters,
          outputSchema: Type.Object({ action: parameters.properties.action, url: Type.Optional(Type.String()) }),
          async execute(_id, input, signal) {
            const request = parse(input)
            if (!request)
              throw new Error('VALIDATION_FAILED')
            const run = getRunContext()
            if (!run)
              throw new Error('PREVIEW_RUN_UNAVAILABLE')
            if (request.action === 'close') {
              if (active?.run === run)
                await active.release()
              const details = { action: request.action }
              return { content: [{ type: 'text', text: 'No preview is active for this turn.' }], details, structuredContent: details }
            }
            const url = await start(run, request, signal)
            const details = { action: request.action, url }
            return { content: [{ type: 'text', text: `Open this exact URL in the Core browser during this turn: ${url}` }], details, structuredContent: details }
          },
        })
      },
    },
  }
}
