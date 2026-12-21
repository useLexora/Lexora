type ColorSlot = number | 'foreground' | 'background' | 'cursor'
const specialColors = ['foreground', 'background', 'cursor'] as const

interface OscParser { registerOscHandler: (id: number, handler: (data: string) => boolean) => unknown }

function colorIndex(value: string): number | undefined {
  const index = Number(value)
  return /^\d+$/u.test(value) && index <= 255 ? index : undefined
}

// XParseColor scales rgb: components, but # notation uses their high bits.
function parseColor(spec: string): string | undefined {
  if (/^#(?:[\da-f]{3}){1,4}$/iu.test(spec)) {
    const width = (spec.length - 1) / 3
    return `#${[0, 1, 2].map(i => spec.slice(1 + width * i, 1 + width * i + Math.min(width, 2)).padEnd(2, '0')).join('').toLowerCase()}`
  }
  const match = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/iu.exec(spec)
  if (!match || match[1].length !== match[2].length || match[1].length !== match[3].length)
    return undefined
  const max = 16 ** match[1].length - 1
  return `#${match.slice(1).map(n => Math.round(Number.parseInt(n, 16) / max * 255).toString(16).padStart(2, '0')).join('')}`
}

export class TerminalPalette {
  readonly #colors = new Map<ColorSlot, string>()

  get colors(): ReadonlyMap<ColorSlot, string> { return this.#colors }

  constructor(parser: OscParser, onRestore?: () => void) {
    const observe = (id: number, apply: (data: string) => void) => parser.registerOscHandler(id, (data) => {
      apply(data)
      return false // xterm owns rendering and query replies.
    })
    const set = (slot: ColorSlot, spec: string) => {
      const value = parseColor(spec)
      if (value)
        this.#colors.set(slot, value)
    }
    observe(4, (data) => {
      const fields = data.split(';')
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const index = colorIndex(fields[i])
        if (index !== undefined)
          set(index, fields[i + 1])
      }
    })
    observe(104, (data) => {
      if (data) {
        for (const field of data.split(';')) {
          const index = colorIndex(field)
          if (index !== undefined)
            this.#colors.delete(index)
        }
      }
      else {
        for (const key of this.#colors.keys()) {
          if (typeof key === 'number')
            this.#colors.delete(key)
        }
      }
      onRestore?.()
    })
    specialColors.forEach((slot, i) => {
      observe(10 + i, (data) => {
        data.split(';', specialColors.length - i).forEach((spec, offset) => set(specialColors[i + offset], spec))
      })
      observe(110 + i, () => {
        this.#colors.delete(slot)
        onRestore?.()
      })
    })
  }

  serialize(): string {
    let data = ''
    for (const [slot, value] of this.#colors) {
      const selector = typeof slot === 'number' ? `4;${slot}` : 10 + specialColors.indexOf(slot)
      data += `\x1B]${selector};${value}\x1B\\`
    }
    return data
  }
}
