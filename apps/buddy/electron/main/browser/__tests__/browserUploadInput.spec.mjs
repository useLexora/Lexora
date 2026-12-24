// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { BrowserDebugger } from '../BrowserDebugger'
import { uploadBrowserFiles } from '../browserFileTransfer'

const target = { frameId: 'main', backendDOMNodeId: 1 }
const files = [{ name: 'note.txt', mimeType: 'text/plain', base64: 'QQ==' }]

function input() {
  const field = document.createElement('input')
  field.type = 'file'
  document.body.replaceChildren(field)
  Object.defineProperty(field, 'files', { writable: true, value: [] })
  field.checkVisibility = () => !field.hidden
  field.getBoundingClientRect = () => new DOMRect(10, 10, 120, 30)
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => field })
  const events = []
  field.oninput = () => events.push('input')
  field.onchange = () => events.push('change')
  class DataTransfer {
    files = []
    items = { add: file => this.files.push(file) }
  }
  const globals = { document, window, top: window, self: window, location, HTMLInputElement, DataTransfer, File, Event }
  const connection = new BrowserDebugger({
    async sendCommand(method, params) {
      if (method === 'Page.createIsolatedWorld')
        return { executionContextId: 1 }
      if (method === 'DOM.resolveNode')
        return { object: { objectId: 'field' } }
      if (method === 'Runtime.callFunctionOn') {
        const operation = runInNewContext(`(${params.functionDeclaration})`, globals)
        return { result: { value: operation.apply(field, params.arguments.map(arg => arg.value)) } }
      }
      return {}
    },
  })
  const select = (dispatch = () => {}, selection = files) => uploadBrowserFiles(connection, target, selection, location.origin, () => {}, dispatch)
  return { field, globals, events, select }
}

it('sets an in-memory File and emits input/change without exposing a filesystem path', async () => {
  const { field, events, select } = input()
  await select()
  expect(events).toEqual(['input', 'change'])
  expect(field.files[0]).toMatchObject({ name: 'note.txt', type: 'text/plain', size: 1 })
})

it.each(['hidden', 'disabled', 'covered', 'directory', 'foreign', 'frame', 'multiple', 'detached'])('rejects %s file controls, including changes immediately before assignment', async (reason) => {
  const { field, globals, events, select } = input()
  await expect(select(() => {
    if (reason === 'hidden' || reason === 'disabled')
      field[reason] = true
    if (reason === 'covered')
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body })
    if (reason === 'directory')
      field.webkitdirectory = true
    if (reason === 'foreign')
      globals.location = { origin: 'https://other.example' }
    if (reason === 'frame')
      globals.top = {}
    if (reason === 'detached')
      field.remove()
  }, reason === 'multiple' ? [...files, ...files] : files)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  expect(field.files).toHaveLength(0)
  expect(events).toEqual([])
})
