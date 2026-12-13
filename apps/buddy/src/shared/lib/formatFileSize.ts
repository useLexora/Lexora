function roundForDisplay(value: number): number {
  return Number(value.toFixed(value >= 10 ? 1 : 2))
}

export function formatFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024)
    return `${sizeBytes} B`
  const units = ['KB', 'MB', 'GB'] as const
  let value = sizeBytes / 1024
  let unit: typeof units[number] = units[0]
  for (const candidate of units.slice(1)) {
    // Compare the displayed value so 1023.99 KB moves up instead of showing as 1024 KB.
    if (roundForDisplay(value) < 1024)
      break
    value /= 1024
    unit = candidate
  }
  return `${roundForDisplay(value)} ${unit}`
}
