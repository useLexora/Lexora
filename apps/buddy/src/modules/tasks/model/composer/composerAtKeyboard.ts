/**
 * Composer @ keyboard enhancements (R-13 / R-16).
 * TODO: expose via desktop.chat settings UI.
 */
export const COMPOSER_AT_KEYBOARD_ENHANCED = true

/** R-16 multi-select gestures (Ctrl+Space toggle; Shift+Arrow range). */
export const COMPOSER_AT_MULTISELECT_ENABLED = true

/**
 * Space confirms the highlighted **file** while the @ suggestion list is open.
 * Directories are entered with Tab; Space is a convenient confirm once the path
 * has been drilled down to a concrete file (hands near Space + arrow keys).
 */
export function shouldSelectFileWithSpace(
  enhanced: boolean,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  option: { kind?: string, entryKind?: string } | undefined,
  activeIndex: number,
): boolean {
  return enhanced
    && event.key === ' '
    && !event.shiftKey
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
    && activeIndex >= 0
    && option?.kind === 'file'
    && option.entryKind !== 'directory'
}
