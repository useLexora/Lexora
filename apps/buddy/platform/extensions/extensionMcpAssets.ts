import type { ExtensionMcpConnectorContribution } from '../../shared/extensions/extensionMcpConnectors.ts'

// Reject scripts (including files renamed to .exe) and mismatched CPU/OS images before review.
export function isNativeMcpImage(bytes: Uint8Array, platform: string): boolean {
  if (bytes.byteLength < 64)
    return false
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const arm = platform.endsWith('-arm64')
  if (platform.startsWith('linux-')) {
    return header.getUint32(0) === 0x7F454C46 && bytes[4] === 2 && bytes[5] === 1
      && [2, 3].includes(header.getUint16(16, true)) && header.getUint16(18, true) === (arm ? 183 : 62)
  }
  if (platform.startsWith('macos-')) {
    return header.getUint32(0, true) === 0xFEEDFACF && header.getUint32(4, true) === (arm ? 0x0100000C : 0x01000007)
      && header.getUint32(12, true) === 2
  }
  const pe = header.getUint32(60, true)
  return platform.startsWith('windows-') && header.getUint16(0) === 0x4D5A && pe >= 64 && pe + 24 <= bytes.byteLength
    && header.getUint32(pe, true) === 0x4550 && header.getUint16(pe + 4, true) === (arm ? 0xAA64 : 0x8664)
    && (header.getUint16(pe + 22, true) & 0x2002) === 2
}

export function validateExtensionMcpFiles(files: ReadonlyMap<string, Uint8Array>, connectors: readonly ExtensionMcpConnectorContribution[]) {
  for (const connector of connectors) {
    if (connector.transport !== 'stdio')
      continue
    for (const [platform, path] of Object.entries(connector.executables)) {
      const bytes = files.get(path)
      if (!bytes || !isNativeMcpImage(bytes, platform))
        throw new Error('EXTENSION_ENTRY_MISSING')
    }
  }
}
