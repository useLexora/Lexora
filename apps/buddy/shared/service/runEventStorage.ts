// The isolated Electron migration tests still need to produce a real old
// profile. Production and development always go through SQLite activation.
export function runEventStorage(profile: string | undefined, requested: string | undefined) {
  return profile === 'test' && requested === 'legacy_jsonl' ? 'legacy_jsonl' : 'sqlite'
}
