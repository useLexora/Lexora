// Adapted from pi-codemode 1.10.0 (MIT). See LICENSE.pi.
// How code mode names tools: the identifiers scripts use, and how the names scripts write match tool names.

/**
 * The identifier a script uses for a tool: characters that are not valid in a JavaScript
 * identifier become `_`. `mcp__docs__search` stays as is, `my-tool` becomes `my_tool`.
 */
export function toCodemodeIdentifier(name: string): string {
  let identifier = ''
  for (const char of name) {
    const valid = identifier === '' ? /^[A-Z_$]$/i.test(char) : /^[\w$]$/.test(char)
    identifier += valid ? char : '_'
  }
  return identifier === '' ? '_' : identifier
}
