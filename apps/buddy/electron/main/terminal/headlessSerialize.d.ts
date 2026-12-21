// The package's public declaration imports browser DOM types; the same addon accepts a headless screen.
declare module '@xterm/addon-serialize/lib/addon-serialize.mjs' {
  export class SerializeAddon {
    activate(terminal: import('@xterm/headless').Terminal): void
    dispose(): void
    serialize(): string
  }
}
