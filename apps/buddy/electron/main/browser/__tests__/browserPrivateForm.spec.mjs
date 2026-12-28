// @vitest-environment jsdom
import { runInThisContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserDebugger } from '../BrowserDebugger'
import { fillBrowserPassword } from '../browserPassword'

const fixtureLogin = { kind: 'login', username: 'fixture-account', password: 'fixture-secret' }

function fixture(markup = '<input autocomplete="username"><input type="password"><button disabled>Continue</button>') {
  document.body.innerHTML = `<form method="post">${markup}</form>`
  const [user, field, submit] = document.querySelectorAll('input, button')
  const nodes = [user, field, submit]
  const remote = new Map()
  const calls = []
  nodes.forEach((node, id) => {
    node.checkVisibility = () => !node.hidden
    node.getBoundingClientRect = () => ({ width: 40, height: 10, left: 0, top: id * 10 })
  })
  document.elementFromPoint = (_, y) => nodes[Math.floor(y / 10)]
  const debuggerPort = new BrowserDebugger({
    isAttached: () => true,
    async sendCommand(method, params) {
      if (method === 'Page.createIsolatedWorld')
        return { executionContextId: 1 }
      if (method === 'DOM.scrollIntoViewIfNeeded')
        return {}
      if (method === 'DOM.resolveNode') {
        const objectId = `input-${params.backendNodeId}`
        remote.set(objectId, nodes[params.backendNodeId - 1])
        return { object: { objectId } }
      }
      if (method === 'Runtime.releaseObjectGroup') {
        remote.clear()
        return {}
      }
      if (method !== 'Runtime.callFunctionOn')
        throw new Error(`Unexpected input dispatch: ${method}`)
      const args = params.arguments.map(arg => arg.objectId ? remote.get(arg.objectId) : arg.value)
      const fn = runInThisContext(`(${params.functionDeclaration})`)
      const value = fn.call(remote.get(params.objectId), ...args)
      if (!params.returnByValue) {
        remote.set('binding', value)
        return { result: { objectId: 'binding' } }
      }
      calls.push({ fn: params.functionDeclaration, result: value, silent: params.silent })
      return { result: { value } }
    },
  })
  const target = backendDOMNodeId => ({ frameId: 'main', backendDOMNodeId })
  const login = { mode: 'login', username: target(1) }
  function fill(request, options = {}, source = location.origin) {
    return fillBrowserPassword(debuggerPort, target(2), source, request, () => {}, options)
  }
  return { user, field, submit, fill, login, target, remote, calls }
}

afterEach(() => {
  document.body.replaceChildren()
  delete document.elementFromPoint
  vi.useRealTimers()
})

describe('private form binding', () => {
  it('delivers keyboard/input/commit events to controlled fields, verifies each value and never presses submit implicitly', async () => {
    const f = fixture()
    const events = []
    for (const name of ['keydown', 'beforeinput', 'input', 'keyup', 'change', 'blur'])
      f.field.addEventListener(name, event => events.push(event.type))
    f.field.addEventListener('keyup', () => f.submit.disabled = !f.field.value)
    const submit = vi.fn(event => event.preventDefault())
    f.field.form.addEventListener('submit', submit)
    const result = await f.fill(async () => fixtureLogin, f.login)
    expect(result).toEqual({ effect: 'confirmed', evidence: ['input-events', 'value-matched'] })
    expect(events).toEqual(['keydown', 'beforeinput', 'input', 'keyup', 'change', 'blur'])
    expect(f.user.value).toBe(fixtureLogin.username)
    expect(f.field.value).toBe(fixtureLogin.password)
    expect(f.submit.disabled).toBe(false)
    expect(submit).not.toHaveBeenCalled()
    expect(f.remote.size).toBe(0)
    expect(f.calls.every(call => call.silent)).toBe(true)
    expect(JSON.stringify([result, f.calls])).not.toMatch(/fixture-(?:account|secret)/)
  })

  it('submits only the same, previously bound and now enabled form control', async () => {
    const f = fixture()
    f.field.addEventListener('keyup', () => f.submit.disabled = false)
    const accepted = []
    f.field.form.addEventListener('submit', (event) => {
      event.preventDefault()
      accepted.push(event.submitter)
    })
    const result = await f.fill(async () => ({ ...fixtureLogin, submit: true }), { ...f.login, submit: f.target(3) })
    expect(accepted).toEqual([f.submit])
    expect(result.evidence).toContain('submitted')
  })

  it('detects async rollback and does not retry or submit', async () => {
    const f = fixture()
    f.submit.disabled = false
    let writes = 0
    f.field.addEventListener('input', () => {
      writes++
      setTimeout(() => f.field.value = '', 15)
    })
    const result = await f.fill(async () => ({ kind: 'password', password: fixtureLogin.password, submit: true }), { submit: f.target(3) })
    expect(result).toEqual({ effect: 'no-effect', evidence: ['input-events', 'value-mismatch'] })
    expect(writes).toBe(1)
  })

  it('rechecks the held field and exact form action after approval before writing either secret', async () => {
    const f = fixture()
    const ask = async () => {
      f.submit.setAttribute('formaction', 'https://another.example.test/collect')
      return { ...fixtureLogin, submit: true }
    }
    await expect(f.fill(ask, { ...f.login, submit: f.target(3) })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect([f.user.value, f.field.value]).toEqual(['', ''])
    expect(f.remote.size).toBe(0)
  })

  it('rejects another form, an unrelated origin, and a changed account without writing a password', async () => {
    const f = fixture()
    const other = document.body.appendChild(document.createElement('form'))
    other.appendChild(f.submit)
    await expect(f.fill(async () => fixtureLogin, { ...f.login, submit: f.target(3) })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    await expect(f.fill(async () => fixtureLogin, f.login, 'https://another.example.test')).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    f.user.value = 'previous'
    expect(await f.fill(async () => fixtureLogin, f.login)).toMatchObject({ effect: 'not-dispatched' })
    expect([f.user.value, f.field.value]).toEqual(['previous', ''])
  })

  it('does not release the secret if a focus handler changes the account mid-fill', async () => {
    const f = fixture()
    f.field.addEventListener('focus', () => f.user.value = 'different-account')
    const result = await f.fill(async () => fixtureLogin, f.login)
    expect(result.effect).not.toBe('confirmed')
    expect(f.field.value).toBe('')
  })

  it('permits one verification field, but not split or disguised code fields, with no legacy password substitution', async () => {
    const f = fixture('<input><input type="tel" autocomplete="one-time-code"><button>Verify</button>')
    const request = async () => ({ kind: 'otp', code: '040021' })
    const options = { mode: 'otp' }
    f.user.autocomplete = 'one-time-code'
    await expect(f.fill(request, options)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    f.user.autocomplete = 'off'
    await expect(f.fill(async () => fixtureLogin.password, options)).rejects.toMatchObject({ code: 'BROWSER_PASSWORD_CANCELLED' })
    expect(await f.fill(request, options)).toMatchObject({ effect: 'confirmed' })
    expect(f.field.value).toBe('040021')
  })
})
