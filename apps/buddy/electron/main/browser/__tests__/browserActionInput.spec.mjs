// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { executeKeyboardAction, executeScrollAction, executeSelectAction, validateBrowserPress } from '../browserActionInput'
import { executePointerAction } from '../browserActionPointer'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserHostError } from '../BrowserHostError'

function fixture(node) {
  document.body.replaceChildren(node)
  Object.defineProperty(node, 'checkVisibility', { value: () => true })
  node.getBoundingClientRect = () => new DOMRect(20, 10, 100, 30)
  const target = {
    actions: ['fill', 'type'],
    backendDOMNodeId: 2,
    frameId: 'main',
    name: 'Example',
    objectId: 'element',
    role: 'textbox',
  }
  const objects = new Map([['element', node]])
  const globals = {
    document,
    window,
    top: window,
    Element,
    Text,
    HTMLInputElement,
    HTMLTextAreaElement,
    HTMLSelectElement,
    HTMLButtonElement,
    HTMLAnchorElement,
    Event,
    setTimeout,
    clearTimeout,
    getComputedStyle,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    innerWidth: 800,
    innerHeight: 600,
  }
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => node })
  const sendCommand = vi.fn(async (method, params) => {
    if (method === 'DOM.focus')
      node.focus()
    if (method === 'Runtime.releaseObject')
      objects.delete(String(params?.objectId))
    if (method === 'DOM.getBoxModel') {
      const border = [20, 10, 120, 10, 120, 40, 20, 40]
      return { model: { border, content: border } }
    }
    if (method === 'Runtime.callFunctionOn') {
      const operation = runInNewContext(`(${params?.functionDeclaration})`, globals)
      const args = (params.arguments ?? []).map(arg => arg.value)
      const value = await operation.apply(objects.get(String(params?.objectId)), args)
      if (!params?.returnByValue && value && typeof value === 'object') {
        objects.set('expectation', value)
        return { result: { objectId: 'expectation' } }
      }
      return { result: { value } }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased')
      node.click()
    return {}
  })
  const page = {
    insertText: vi.fn(async (text) => {
      if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
        node.setRangeText(text, node.selectionStart, node.selectionEnd, 'end')
      }
      else {
        const selection = document.getSelection()
        const range = selection.getRangeAt(0)
        range.deleteContents()
        const added = document.createTextNode(text)
        range.insertNode(added)
        selection.collapse(added, text.length)
      }
      node.dispatchEvent(new Event('input'))
    }),
    sendInputEvent: vi.fn(),
  }
  const context = {
    connection: new BrowserDebugger({ attach() {}, detach() {}, isAttached: () => true, sendCommand }),
    session: { sendCommand },
    mainFrameId: 'main',
    dispatch: vi.fn(),
    assertCurrent: () => {},
    isProtected: () => false,
    showCursor: () => {},
  }
  const keyboard = action => executeKeyboardAction(context, page, target, action)
  return { context, keyboard, node, objects, page, target, sendCommand }
}

describe('browser form actions in a fixed document', () => {
  it('checks the full replacement and the actual caret insertion without returning field contents', async () => {
    const { node, keyboard, objects } = fixture(document.createElement('input'))
    node.value = 'before'
    await expect(keyboard({ kind: 'fill', ref: 'e1', text: 'hello' })).resolves.toEqual({ effect: 'confirmed', evidence: ['value-matched'] })
    node.setSelectionRange(1, 4)
    await expect(keyboard({ kind: 'type', ref: 'e1', text: 'i🙂', slowly: true })).resolves.toEqual({ effect: 'confirmed', evidence: ['value-matched'] })
    expect(node.value).toBe('hi🙂o')
    expect(objects.size).toBe(1)
  })

  it('does not exceed maxlength or claim success after a controlled input rolls back', async () => {
    const { node, page, keyboard } = fixture(document.createElement('input'))
    node.maxLength = 4
    node.value = 'old'
    await expect(keyboard({ kind: 'fill', ref: 'e1', text: 'oversize' })).resolves.toEqual({ effect: 'no-effect', evidence: ['value-mismatch'] })
    expect(node.value).toBe('old')
    expect(page.insertText).not.toHaveBeenCalled()
    node.oninput = () => {
      setTimeout(() => {
        node.value = 'old'
      }, 0)
    }
    await expect(keyboard({ kind: 'fill', ref: 'e1', text: 'new' })).resolves.toEqual({ effect: 'no-effect', evidence: ['value-mismatch'] })
    expect(node.value).toBe('old')
    expect(page.insertText).toHaveBeenCalledTimes(1)
  })

  it('verifies rich text and reports partial changes without retrying the insertion', async () => {
    const { node, keyboard, page } = fixture(document.createElement('div'))
    node.tabIndex = 0
    node.setAttribute('contenteditable', 'true')
    Object.defineProperties(node, {
      isContentEditable: { value: true },
      innerText: { get: () => node.textContent },
    })
    node.innerHTML = '<b>old</b>'
    await expect(keyboard({ kind: 'fill', ref: 'e1', text: 'hello' })).resolves.toMatchObject({ effect: 'confirmed' })
    node.oninput = () => {
      node.textContent = 'hello!'
    }
    await expect(keyboard({ kind: 'type', ref: 'e1', text: 'world' })).resolves.toEqual({ effect: 'unknown', evidence: ['value-mismatch'] })
    expect(node.textContent).toBe('hello!')
    expect(page.insertText).toHaveBeenCalledTimes(2)
  })

  it('stops slow typing after the first character when a different field takes focus', async () => {
    const { node, page, keyboard } = fixture(document.createElement('input'))
    const other = document.createElement('input')
    document.body.append(other)
    node.oninput = () => other.focus()
    await expect(keyboard({ kind: 'type', ref: 'e1', text: '12', slowly: true })).rejects.toMatchObject({ reason: 'TARGET_NOT_FOCUSABLE' })
    expect(node.value).toBe('1')
    expect(other.value).toBe('')
    expect(page.insertText.mock.calls).toEqual([['1']])
  })

  it('rechecks protected metadata after focusing and stops before writing or pressing a key', async () => {
    const { node, page, keyboard } = fixture(document.createElement('input'))
    node.onfocus = () => {
      node.autocomplete = 'one-time-code'
    }
    await expect(keyboard({ kind: 'fill', ref: 'e1', text: '1234' })).rejects.toMatchObject({ code: 'BROWSER_HUMAN_INPUT_REQUIRED' })
    expect(page.insertText).not.toHaveBeenCalled()
    expect(page.sendInputEvent).not.toHaveBeenCalled()
  })

  it('permits scoped editor commands, blocks window and clipboard shortcuts and stops on loss of control', async () => {
    const { context, node, page, keyboard } = fixture(document.createElement('input'))
    node.focus()
    const action = { kind: 'press', ref: 'e1', key: 'z', modifiers: ['Control', 'Shift'] }
    validateBrowserPress(action)
    // JSDOM can only synthesize untrusted DOM events; the transport send
    // alone must not be reported as verified input at the target.
    page.sendInputEvent.mockImplementationOnce(() => node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true })))
    await expect(keyboard(action)).resolves.toEqual({ effect: 'unknown' })
    expect(page.sendInputEvent.mock.calls.map(([event]) => event)).toEqual([
      { keyCode: 'z', modifiers: ['control', 'shift'], type: 'keyDown' },
      { keyCode: 'z', modifiers: ['control', 'shift'], type: 'keyUp' },
    ])
    for (const key of ['v', 'w', 'Insert', 'Tab', 'Escape', 'Delete']) {
      expect(() => validateBrowserPress({ ...action, key })).toThrow()
    }
    page.sendInputEvent.mockClear()
    page.sendInputEvent.mockImplementationOnce(() => {
      context.assertCurrent = () => {
        throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Control changed')
      }
    })
    await expect(keyboard({ kind: 'press', ref: 'e1', key: 'Enter' })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    expect(page.sendInputEvent.mock.calls.map(([event]) => event.type)).toEqual(['keyDown'])
  })

  it('selects only unique exact labels, independently from the option value', async () => {
    const { node, context, target } = fixture(document.createElement('select'))
    node.multiple = true
    node.innerHTML = `<option value="Green">Red</option><option value="g">Green</option>
      <optgroup label="More"><option value="b" label="Blue">Other</option></optgroup>
      <option>Duplicate</option><option>Duplicate</option><option hidden>Hidden</option>
      <option style="visibility:hidden">Invisible</option>
      <optgroup style="display:none"><option>Green</option><option>Secret</option></optgroup>
      <optgroup disabled><option>Locked</option></optgroup>`
    const select = (...values) => executeSelectAction(context, target, { kind: 'select', ref: 'e1', by: 'label', values })
    for (const label of ['Duplicate', 'Hidden', 'Invisible', 'Secret', 'Locked', 'green', 'g', 'Other'])
      await expect(select('Blue', label)).rejects.toMatchObject({ reason: 'TARGET_NOT_SELECTABLE' })
    expect(node.selectedIndex).toBe(-1)
    await expect(select('Green', 'Blue')).resolves.toMatchObject({ effect: 'confirmed' })
    expect(Array.from(node.selectedOptions, option => option.value)).toEqual(['g', 'b'])
  })

  it('checks select and checkbox state after handlers run, including no-op and rejected changes', async () => {
    const select = fixture(document.createElement('select'))
    select.node.innerHTML = '<option value="a">A</option><option value="b">B</option><option disabled value="x">X</option>'
    const choose = value => executeSelectAction(select.context, select.target, { kind: 'select', ref: 'e1', values: [value] })
    await expect(choose('x')).rejects.toMatchObject({ reason: 'TARGET_NOT_SELECTABLE' })
    expect(select.context.dispatch).not.toHaveBeenCalled()
    await expect(choose('b')).resolves.toEqual({ effect: 'confirmed', evidence: ['selection'] })
    select.node.onchange = () => {
      select.node.value = 'b'
    }
    await expect(choose('a')).resolves.toMatchObject({ effect: 'no-effect' })
    expect(select.node.value).toBe('b')
    const checkbox = fixture(document.createElement('input'))
    checkbox.node.type = 'checkbox'
    const check = checked => executePointerAction(checkbox.context, { kind: 'setChecked', ref: 'e1', checked }, checkbox.target)
    await expect(check(false)).resolves.toEqual({ effect: 'confirmed', evidence: ['checked'] })
    expect(checkbox.context.dispatch).not.toHaveBeenCalled()
    await expect(check(true)).resolves.toMatchObject({ effect: 'confirmed' })
    checkbox.node.onclick = event => event.preventDefault()
    await expect(check(false)).resolves.toMatchObject({ effect: 'no-effect' })
    expect(checkbox.node.checked).toBe(true)
  })

  it('verifies the actual scroll container, horizontal CSS pixels and a clamped boundary', async () => {
    const { node, context, target } = fixture(document.createElement('div'))
    node.style.overflowX = 'auto'
    Object.defineProperties(node, { clientWidth: { value: 200 }, scrollWidth: { value: 500 } })
    node.scrollBy = ({ left }) => {
      node.scrollLeft = Math.max(0, Math.min(300, node.scrollLeft + (left ?? 0)))
    }
    const scroll = (amount, direction) => executeScrollAction(context, { kind: 'scroll', ref: 'e1', amount, direction }, target)
    await expect(scroll(30, 'left')).resolves.toEqual({ effect: 'no-effect' })
    await expect(scroll('half-page', 'right')).resolves.toEqual({ effect: 'confirmed', evidence: ['scrolled'] })
    expect(node.scrollLeft).toBe(100)
    await expect(scroll(35, 'left')).resolves.toMatchObject({ effect: 'confirmed' })
    expect(node.scrollLeft).toBe(65)
  })
})
