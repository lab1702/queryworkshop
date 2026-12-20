// How the subject line of an operator in a plan stays readable on the orange of a hot operator.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('the subject line of an operator in a plan', () => {
  const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
  type Theme = 'light' | 'dark'
  /** A colour token as the theme picks it from its light-dark() pair. */
  const token = (name: string, theme: Theme): number[] => {
    const pair = new RegExp(`--${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\);`).exec(css)!
    const hex = pair[theme === 'light' ? 1 : 2]
    return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16))
  }
  /** The value a rule gives a property, as written. */
  const ruleValue = (selector: string, property: string): string => {
    const at = css.indexOf(`\n${selector} {`)
    expect(at, selector).toBeGreaterThanOrEqual(0)
    const body = css.slice(at, css.indexOf('}', at))
    return new RegExp(`\\n\\s*${property}: ([^;]+);`).exec(body)![1]
  }
  /**
   * Works out the colour the page gets from a value made of var() and color-mix() by the heat,
   * the forms the plan uses. color-mix in srgb mixes the channels as they are written.
   */
  const resolve = (value: string, theme: Theme, heat: number): number[] => {
    const plain = /^var\(--([a-z-]+)\)$/.exec(value.trim())
    if (plain) return token(plain[1], theme)
    const mixed = /^color-mix\(in srgb, var\(--([a-z-]+)\) calc\(var\(--plan-heat, 0\) \* (\d+)%\), var\(--([a-z-]+)\)\)$/.exec(value.trim())
    expect(mixed, value).not.toBeNull()
    const share = Math.min(1, (heat * Number(mixed![2])) / 100)
    const [first, second] = [token(mixed![1], theme), token(mixed![3], theme)]
    return first.map((part, at) => part * share + second[at] * (1 - share))
  }
  const luminance = (rgb: number[]): number => {
    const [r, g, b] = rgb
      .map((part) => part / 255)
      .map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a: number[], b: number[]): number => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y)
    return (light + 0.05) / (dark + 0.05)
  }

  it('works the box out as the page draws it', () => {
    // The hottest light box is the orange mixed 70% into white.
    const box = resolve(ruleValue('.plan-node', 'background'), 'light', 1)
    expect(box.map((part) => Math.floor(part))).toEqual([0xff, 0xb8, 0x76])
  })

  it('stays at 4.5:1 or more on the box at every share of the time, in both themes', () => {
    const background = ruleValue('.plan-node', 'background')
    const text = ruleValue('.plan-node-subject', 'color')
    for (const theme of ['light', 'dark'] as const) {
      for (let step = 0; step <= 100; step++) {
        const heat = step / 100
        const ratio = contrast(resolve(text, theme, heat), resolve(background, theme, heat))
        expect(ratio, `${theme} at heat ${heat}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('is still dim on an operator that took none of the time', () => {
    const text = ruleValue('.plan-node-subject', 'color')
    for (const theme of ['light', 'dark'] as const) expect(resolve(text, theme, 0)).toEqual(token('text-dim', theme))
  })
})
