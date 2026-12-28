// @vitest-environment jsdom
import { runInThisContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { browserInspectionSourceSchema, browserReadOptionsSchema } from '../../../../shared/browser/reading'
import { BROWSER_INSPECTION_FUNCTION } from '../browserInspectionScript'

const inspect = runInThisContext(`(${BROWSER_INSPECTION_FUNCTION})`)

function fixture(markup) {
  document.body.innerHTML = markup
  for (const node of document.querySelectorAll('input,textarea,select,button')) {
    node.checkVisibility = () => !node.hidden
    for (const name of ['value', 'validationMessage']) {
      Object.defineProperty(node, name, {
        get() {
          throw new Error(`Read a private property: ${name}`)
        },
      })
    }
  }
}

afterEach(() => document.body.replaceChildren())

describe('isolated form inspection', () => {
  it('reports native constraint flags and availability without triggering invalid/submit or inspecting values', () => {
    fixture(`<input required><form id="target" novalidate>
      <input type="email" value="fixture-invalid" aria-invalid="true">
      <select required><option value="">Choose</option></select>
      <textarea>fixture-text</textarea>
      <fieldset disabled><input required></fieldset>
      <input readonly required>
      <button aria-disabled="true">Continue</button>
    </form>`)
    document.querySelector('textarea').setCustomValidity('fixture-private-message')
    const form = document.querySelector('form')
    const events = []
    for (const name of ['invalid', 'submit', 'change', 'input', 'focus'])
      form.addEventListener(name, event => events.push(event.type), true)
    const source = inspect.call(document, 'form', '#target')
    expect(browserInspectionSourceSchema.parse(source).items).toMatchObject([
      { index: 0, formIndex: 0, noValidate: true, type: 'email', willValidate: true, ariaInvalid: true, valid: false, issues: ['typeMismatch'] },
      { index: 1, required: true, valid: false, issues: ['valueMissing'] },
      { index: 2, type: 'textarea', valid: false, issues: ['customError'] },
      { index: 3, disabled: true, willValidate: false },
      { index: 4, readOnly: true, willValidate: false },
      { index: 5, type: 'submit', disabled: true },
    ])
    expect(source.items[3]).not.toHaveProperty('valid')
    expect(JSON.stringify(source)).not.toContain('fixture')
    expect(events).toEqual([])
    expect(inspect.call(document.querySelector('textarea'), 'form', null).items).toHaveLength(1)
    expect(inspect.call(document, 'form', '.missing')).toEqual({ error: 'missing-region' })
  })

  it('omits validation results for sensitive controls and does not expose raw names, labels or destinations', () => {
    fixture(`<form action="https://example.test/fixture-token">
      <input type="hidden" name="fixture-secret">
      <input type="password" required aria-invalid="true">
      <input autocomplete="one-time-code" required>
      <label>API key <input required name="fixture-key"></label>
      <input autocomplete="cc-number" required>
      <textarea aria-labelledby="label">fixture-text</textarea><span id="label">验证码</span>
      <input type="file" required>
    </form>`)
    const source = inspect.call(document, 'form', null)
    expect(browserInspectionSourceSchema.parse(source).items).toHaveLength(6)
    for (const control of source.items) {
      expect(control.protected).toBe(true)
      for (const key of ['valid', 'issues', 'ariaInvalid', 'value', 'validationMessage'])
        expect(control).not.toHaveProperty(key)
    }
    expect(JSON.stringify(source)).not.toMatch(/fixture|API key|验证码|example.test/)
    const leaked = { ...source, items: [{ ...source.items[0], valid: false, issues: ['valueMissing'] }] }
    expect(browserInspectionSourceSchema.safeParse(leaked).success).toBe(false)
  })

  it('bounds the source and rejects attribute or state selectors that could probe private fields', () => {
    fixture('<input>'.repeat(201))
    const source = browserInspectionSourceSchema.parse(inspect.call(document, 'form', null))
    expect(source.items).toHaveLength(200)
    expect(source.sourceTruncated).toBe(true)
    for (const selector of ['input[value^="x"]', 'input:valid', 'input:not(:checked)', 'form:has(input:invalid)', ':autofill'])
      expect(browserReadOptionsSchema.safeParse({ mode: 'form', selector }).success).toBe(false)
    expect(browserReadOptionsSchema.safeParse({ mode: 'form', selector: 'form .section > input' }).success).toBe(true)
  })
})
