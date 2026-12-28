import { describe, expect, it } from 'vitest'
import { COMPOSER_AT_KEYBOARD_ENHANCED, shouldSelectFileWithSpace } from '../composerAtKeyboard'

describe('composerAtKeyboard (R-13)', () => {
  it('enables enhanced @ keyboard behavior by default (settings UI TODO)', () => {
    expect(COMPOSER_AT_KEYBOARD_ENHANCED).toBe(true)
  })

  it('selects a highlighted file with Space when enhanced', () => {
    const space = { key: ' ', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }
    expect(shouldSelectFileWithSpace(true, space, { kind: 'file', entryKind: 'file' }, 0)).toBe(true)
    expect(shouldSelectFileWithSpace(true, space, { kind: 'file' }, 0)).toBe(true)
  })

  it('does not select directories with Space (Tab enters directories)', () => {
    const space = { key: ' ', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }
    expect(shouldSelectFileWithSpace(true, space, { kind: 'file', entryKind: 'directory' }, 0)).toBe(false)
  })

  it('ignores Space when modifiers are held or enhancement is off', () => {
    const base = { key: ' ', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }
    expect(shouldSelectFileWithSpace(true, { ...base, ctrlKey: true }, { kind: 'file', entryKind: 'file' }, 0)).toBe(false)
    expect(shouldSelectFileWithSpace(false, base, { kind: 'file', entryKind: 'file' }, 0)).toBe(false)
    expect(shouldSelectFileWithSpace(true, base, { kind: 'file', entryKind: 'file' }, -1)).toBe(false)
  })
})
