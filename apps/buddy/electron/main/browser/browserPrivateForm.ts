import { classifyBrowserAuthenticationField } from './browserPrivacy'

export const BIND_PRIVATE_FORM = String.raw`function(origin, mode, user, submit) {
  const classify = (${classifyBrowserAuthenticationField.toString()})
  const field = this
  const form = field.form
  const href = location.href
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  const value = input => descriptor.get.call(input)
  const label = input => [input.id, input.name, input.getAttribute('aria-label'), input.placeholder,
    ...Array.from(input.labels ?? [], item => item.textContent),
    ...(input.getAttribute('aria-labelledby') ?? '').split(/\s+/).slice(0, 16).map(id => document.getElementById(id)?.textContent)
  ].join(' ')
  const identity = input => [input.type, input.name, input.id, input.autocomplete, input.maxLength].join('\n')
  const originalField = identity(field)
  const originalUser = user && identity(user)
  const originalSubmit = submit && identity(submit)
  const destination = button => {
    const raw = button?.getAttribute('formaction') ?? form?.getAttribute('action')
    if (!raw && location.protocol === 'about:') return origin
    const url = new URL(raw || location.href, document.baseURI)
    return url.origin === origin && !url.username && !url.password && /^https?:$/.test(url.protocol) ? url.href : null
  }
  const originalAction = destination(null)
  const originalDestination = destination(submit)
  const enabled = node => !node.matches(':disabled') && !node.closest('[aria-disabled="true"]')
  const visible = node => node.isConnected && !node.closest('[inert], [aria-hidden="true"]')
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const actionable = node => {
    if (!visible(node) || node.ownerDocument !== document) return false
    const bounds = node.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return false
    let x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2
    const hit = document.elementFromPoint(x, y)
    if (!hit || (hit !== node && !node.contains(hit))) return false
    let view = window
    while (true) {
      if (view.origin !== origin) return false
      if (view === view.top) return view.location.origin === origin
      if (view.location.origin !== origin && !/^about:(?:blank|srcdoc)(?:[?#]|$)/.test(view.location.href)) return false
      const frame = view.frameElement
      if (!frame || frame.localName !== 'iframe' || frame.contentWindow !== view || !visible(frame)
        || !frame.offsetWidth || !frame.offsetHeight || frame.ownerDocument !== view.parent.document) return false
      const rect = frame.getBoundingClientRect()
      x = rect.left + (x + frame.clientLeft) * rect.width / frame.offsetWidth
      y = rect.top + (y + frame.clientTop) * rect.height / frame.offsetHeight
      if (view.parent.document.elementFromPoint(x, y) !== frame) return false
      view = view.parent
    }
  }
  const editable = node => node instanceof HTMLInputElement && node.form === form && !node.readOnly
    && !node.matches('[aria-readonly="true"]') && enabled(node) && actionable(node)
  const valid = () => {
    if (location.href !== href || !originalAction || !originalDestination || destination(null) !== originalAction
      || destination(submit) !== originalDestination || !editable(field) || originalField !== identity(field)) return false
    const kind = classify({ type: field.type, autocomplete: field.autocomplete, maxLength: field.maxLength, label: label(field) })
    if (kind !== (mode === 'otp' ? 'otp' : 'password')) return false
    if (mode === 'otp' && Array.from(document.querySelectorAll('input[autocomplete]'))
      .filter(input => input.autocomplete.toLowerCase().split(/\s+/).includes('one-time-code')).length !== 1) return false
    if (user && (!editable(user) || user === field || identity(user) !== originalUser
      || !['text', 'email', 'tel'].includes(user.type)
      || /\b(?:cc-\w+|transaction-\w+|one-time-code|current-password|new-password)\b/i.test(user.autocomplete)
      || /\b(?:token|password|secret|card|pin|otp|cvv)\b|密码|验证码|银行卡|令牌/i.test(label(user))
      || (!form && (user.closest('[role="form"]') ?? user.parentElement) !== (field.closest('[role="form"]') ?? field.parentElement)))) return false
    return !submit || (form instanceof HTMLFormElement && submit.form === form && submit.type === 'submit'
      && (submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement)
      && identity(submit) === originalSubmit && actionable(submit))
  }
  let submitted = false, blocked = false
  const guard = event => {
    if (!form || event.target !== form) return
    const button = event.submitter
    const method = (button?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get').toLowerCase()
    if (!destination(button) || (method !== 'post' && (field.name || user?.name))) {
      event.preventDefault()
      blocked = true
    } else {
      submitted = true
    }
  }
  const write = (node, text, expectedUser) => {
    if ((node.maxLength >= 0 && text.length > node.maxLength) || /[\r\n]/.test(text)) return 'rejected'
    node.focus({ preventScroll: true })
    const focused = () => valid() && document.activeElement === node && !submitted && !blocked && !value(node)
      && (node === user || !user || value(user) === expectedUser)
    if (!focused()) return 'changed'
    const keyboard = type => node.dispatchEvent(new KeyboardEvent(type, {
      key: 'Unidentified', bubbles: true, cancelable: true, composed: true
    }))
    const input = type => node.dispatchEvent(new InputEvent(type, {
      inputType: 'insertText', bubbles: true, cancelable: type === 'beforeinput', composed: true
    }))
    const allowed = keyboard('keydown') && focused() && input('beforeinput') && focused()
    if (allowed) {
      descriptor.set.call(node, text)
      if (value(node) === text) input('input')
    }
    keyboard('keyup')
    if (!allowed || value(node) !== text) return 'rejected'
    node.dispatchEvent(new Event('change', { bubbles: true }))
    if (document.activeElement === node) node.blur()
    return value(node) === text ? 'filled' : 'rejected'
  }
  return function(phase, username, secret) {
    if (phase === 'dispose') {
      window.removeEventListener('submit', guard, true)
      return 'disposed'
    }
    if (blocked) return 'blocked'
    if (submitted) return 'submitted'
    if (!valid()) return 'changed'
    if (phase === 'ready') return !value(field) ? 'ready' : 'changed'
    if (phase === 'username' || phase === 'fill') {
      if (value(field)) return 'changed'
      if (form) window.addEventListener('submit', guard, true)
      if (phase === 'username') {
        if (value(user) === username) return 'filled'
        return value(user) ? 'conflict' : write(user, username)
      }
      if (user && value(user) !== username) return 'rejected'
      return write(field, secret, username)
    }
    if ((user && value(user) !== username) || value(field) !== secret) return 'rejected'
    if (phase === 'verify') return 'matched'
    if (phase !== 'submit' || !submit || !enabled(submit)) return 'blocked'
    if (!form.noValidate && !submit.formNoValidate && form.matches(':invalid')) return 'invalid'
    submit.click()
    return blocked ? 'blocked' : submitted ? 'submitted' : 'clicked'
  }
}`
