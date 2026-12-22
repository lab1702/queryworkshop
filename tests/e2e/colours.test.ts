/**
 * The colours of the real app, as the browser works them out: that text can be read on what is behind it in both
 * themes, and that what is selected, chosen or focused can be told in a contrast theme, which takes the app's own
 * colours away.
 */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Locator, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd, succeeded } from './app'

const root = resolve(__dirname, '../..')
const THEMES = ['light', 'dark'] as const
type Theme = (typeof THEMES)[number]
/** Red, green, blue and how opaque, each from 0 to 1. */
type Colour = [number, number, number, number]

let app: ElectronApplication
let page: Page
let userData: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()

/** A colour as the browser writes it: rgb() with whole numbers, or color(srgb …) for one that is mixed. */
function colour(text: string): Colour {
  const [red, green, blue, alpha = 1] = (/^[a-z]+\((?:srgb )?(.*)\)$/.exec(text)?.[1].match(/[\d.]+(?:e-\d+)?/g) ?? []).map(Number)
  if (blue === undefined) throw new Error(`Not a colour: ${text}`)
  return text.startsWith('color(') ? [red, green, blue, alpha] : [red / 255, green / 255, blue / 255, alpha]
}
const luminance = ([red, green, blue]: Colour): number => {
  const [r, g, b] = [red, green, blue].map((part) => (part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
/** The WCAG contrast ratio of two colours; small text needs 4.5. */
const contrast = (a: string, b: string): number => {
  const [dark, light] = [luminance(colour(a)), luminance(colour(b))].sort((x, y) => x - y)
  return (light + 0.05) / (dark + 0.05)
}

/** How something is painted: its text, what is behind that, and the lines around it. */
interface Painted {
  text: string
  background: string
  border: string
  outline: string
}
const painted = (what: Locator, pseudo?: string): Promise<Painted> =>
  what.evaluate((element, part) => {
    const style = getComputedStyle(element, part)
    let background = style.backgroundColor
    // What is behind it is the first thing around it that is not clear.
    for (let around = element.parentElement; around && background === 'rgba(0, 0, 0, 0)'; around = around.parentElement) {
      background = getComputedStyle(around).backgroundColor
    }
    const { color, borderTopStyle, borderTopWidth, borderTopColor, outlineStyle, outlineWidth, outlineColor } = style
    const line = (kind: string, width: string, its: string): string => (kind === 'none' ? 'none' : `${width} ${its}`)
    return {
      text: color,
      background,
      border: line(borderTopStyle, borderTopWidth, borderTopColor),
      outline: line(outlineStyle, outlineWidth, outlineColor)
    }
  }, pseudo)
/** The colours of a style as the browser works them out, by what they are written as. */
const resolved = (...written: string[]): Promise<Record<string, string>> =>
  page.evaluate((all) => {
    const probe = document.body.appendChild(document.createElement('i'))
    probe.style.setProperty('forced-color-adjust', 'none')
    const found = Object.fromEntries(
      all.map((each) => {
        probe.style.color = ''
        probe.style.color = each
        return [each, getComputedStyle(probe).color]
      })
    )
    probe.remove()
    return found
  }, written)

async function wear(theme: Theme): Promise<void> {
  await app.evaluate(({ nativeTheme }, source) => void (nativeTheme.themeSource = source), theme)
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark')
}
async function inBothThemes(check: (theme: Theme) => Promise<void>): Promise<void> {
  for (const theme of THEMES) {
    await wear(theme)
    await check(theme)
  }
  await wear('light')
}

async function type(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
}
async function run(sql: string): Promise<void> {
  await type(sql)
  await runToEnd(page)
  await succeeded(page)
}
const cell = (row: number, column: number): Locator => page.locator('.grid-row').nth(row).locator('.grid-cell').nth(column)

beforeAll(async () => {
  userData = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-colours-')))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
  await page.keyboard.press('ControlOrMeta+N')
  await page.keyboard.press('ControlOrMeta+N')
  await run('select null as a, 1 as b union all select null, 2 union all select null, 3')
})

afterAll(() => closeAndRemove(app, userData))

describe('text in the light and the dark theme', () => {
  it('is measured as WCAG does', () => {
    expect(contrast('rgb(0, 0, 0)', 'rgb(255, 255, 255)')).toBeCloseTo(21, 5)
    expect(contrast('rgb(107, 111, 120)', 'color(srgb 0.811765 0.886275 0.984314)')).toBeCloseTo(3.82, 2)
  })

  it('keeps a NULL and the number of a selected row readable, with the keyboard in the grid or not', async () => {
    await inBothThemes(async (theme) => {
      await cell(0, 0).click()
      await page.keyboard.press('Shift+ArrowRight')
      const readable = async (what: Locator, name: string): Promise<string> => {
        const { text, background } = await painted(what)
        expect(contrast(text, background), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5)
        return background
      }
      const inGrid = await readable(cell(0, 0), 'NULL, selected')
      await readable(page.locator('.grid-rownum.is-selected'), 'row number')
      // Not selected, it is dim on a background of its own.
      expect(await readable(cell(1, 0), 'NULL')).not.toBe(inGrid)
      await page.locator('.monaco-editor').first().click()
      // The selection is another colour then, and the NULL is still to be read on it.
      expect(await readable(cell(0, 0), 'NULL, the keyboard elsewhere')).not.toBe(inGrid)
    })
  })

  it('keeps the close button of a tab readable on every colour a tab takes', async () => {
    await inBothThemes(async (theme) => {
      const backgrounds = new Set<string>()
      const active = page.locator('.doc-tab.is-active .doc-tab-close')
      const other = page.locator('.doc-tab:not(.is-active)').first()
      const check = async (what: Locator, name: string): Promise<void> => {
        const { text, background } = await painted(what)
        backgrounds.add(background)
        expect(contrast(text, background), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5)
      }
      await page.locator('.status-bar').hover()
      await check(active, 'showing')
      await check(other.locator('.doc-tab-close'), 'not showing')
      await other.locator('.doc-tab-title').hover()
      await check(other.locator('.doc-tab-close'), 'under the pointer')
      expect(backgrounds.size).toBe(3)
    })
  })

  it('is readable on every background the app has', async () => {
    const backgrounds = ['surface', 'chrome', 'chrome-dark', 'grid-header', 'hover', 'selected', 'selected-dim']
    const more = ['tab-active', 'status', 'status-running', 'status-error', 'null-bg']
    const dimmer = ['text-dim', 'accent', 'error', 'value-string']
    const written = (name: string): string => `var(--${name})`
    await inBothThemes(async (theme) => {
      const colours = await resolved(...['text', ...backgrounds, ...more, ...dimmer].map(written))
      const check = (text: string, background: string): void =>
        expect(
          contrast(colours[written(text)], colours[written(background)]),
          `${theme} ${text} on ${background}`
        ).toBeGreaterThanOrEqual(4.5)
      for (const background of [...backgrounds, ...more]) check('text', background)
      // Dim text, links, errors and text in a value tree are on the plain backgrounds only, and at the top of a dialog.
      for (const text of dimmer) for (const background of ['surface', 'grid-header', 'chrome']) check(text, background)
      check('text-dim', 'null-bg')
    })
  })

  it('has an edge that can be seen round what is typed or chosen in, and round Actual Plan while it is on', async () => {
    const plan = page.getByRole('button', { name: 'Actual Plan' })
    await plan.click()
    await expect.poll(() => plan.getAttribute('aria-pressed')).toBe('true')
    await inBothThemes(async (theme) => {
      const boxes = { database: page.getByLabel('Current database'), filter: page.getByLabel('Filter objects'), plan }
      for (const [name, box] of Object.entries(boxes)) {
        const { border, background } = await painted(box)
        const around = (await painted(box.locator('xpath=..'))).background
        const edge = border.replace(/^\S+ /, '')
        expect(contrast(edge, background), `${theme} ${name}, inside`).toBeGreaterThanOrEqual(3)
        expect(contrast(edge, around), `${theme} ${name}, outside`).toBeGreaterThanOrEqual(3)
      }
      // Under the pointer it is still told from the buttons that are off.
      const { border } = await painted(plan)
      await page.locator('.status-bar').hover()
      expect((await painted(plan)).border).toBe(border)
      await plan.hover()
    })
    await plan.click()
    await expect.poll(() => plan.getAttribute('aria-pressed')).toBe('false')
  })

  it('has buttons of its own in a dialog, with the focus ring that all else has', async () => {
    await cell(0, 1).dblclick()
    const viewer = page.locator('dialog.value-viewer')
    await viewer.waitFor()
    // The keys are what a focus ring is for.
    await page.keyboard.press('Tab')
    const [copy, close] = ['Copy', 'Close'].map((name) => viewer.getByRole('button', { name }))
    await inBothThemes(async (theme) => {
      const colours = await resolved('var(--accent)', 'var(--surface)', 'var(--control-border)', 'var(--text)')
      await close.focus()
      expect(await painted(copy), theme).toEqual({
        text: colours['var(--text)'],
        background: colours['var(--surface)'],
        border: `1px ${colours['var(--control-border)']}`,
        outline: 'none'
      })
      expect((await painted(close)).outline, theme).toBe(`2px ${colours['var(--accent)']}`)
    })
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })
    // The grid has the keyboard again, and would have its frame.
    await page.locator('.monaco-editor').first().click()
  })

  it('can be read in brackets after a name in Object Explorer, also under the pointer', async () => {
    const row = page.locator('.tree-row:not([aria-selected="true"])', { has: page.locator('.tree-detail') }).first()
    await inBothThemes(async (theme) => {
      await page.locator('.status-bar').hover()
      const plain = await painted(row.locator('.tree-detail'))
      expect(contrast(plain.text, plain.background), theme).toBeGreaterThanOrEqual(4.5)
      await row.hover()
      await expect.poll(async () => (await painted(row.locator('.tree-detail'))).background, { message: theme }).not.toBe(plain.background)
      const { text, background } = await painted(row.locator('.tree-detail'))
      expect(contrast(text, background), `${theme}, under the pointer`).toBeGreaterThanOrEqual(4.5)
    })
  })

  it('can be read at the top of the value viewer, where the type and the row are dim', async () => {
    await cell(0, 1).dblclick()
    const viewer = page.locator('dialog.value-viewer')
    await viewer.waitFor()
    const ratios: [string, number][] = []
    await inBothThemes(async (theme) => {
      for (const part of ['name', 'type', 'row']) {
        const { text, background } = await painted(viewer.locator(`.value-viewer-${part}`))
        ratios.push([`${theme} ${part}`, contrast(text, background)])
      }
    })
    // Closed before anything is checked, or it would be in the way of every test after this one.
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })
    await page.locator('.monaco-editor').first().click()
    for (const [name, ratio] of ratios) expect(ratio, name).toBeGreaterThanOrEqual(4.5)
  })

  it("can be read in the editor's own empty boxes, which have no other name on screen", async () => {
    await type('')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H')
    const replace = page.locator('.find-widget.visible.replaceToggled .monaco-inputbox', { has: page.getByPlaceholder('Replace') })
    await replace.waitFor()
    await inBothThemes(async (theme) => {
      // The editor takes its colours after the page has.
      await expect
        .poll(async () => {
          const { background } = await painted(replace)
          return contrast((await painted(replace.locator('textarea'), '::placeholder')).text, background)
        }, { message: `${theme} Replace` })
        .toBeGreaterThanOrEqual(4.5)
    })
    await page.keyboard.press('Escape')
    await page.locator('.find-widget.visible').waitFor({ state: 'detached' })
  })

  it("can be read beside the items of the editor's own menu, where the keys are", async () => {
    await page.locator('.monaco-editor .view-lines').first().click({ button: 'right' })
    const keys = page.locator('.monaco-menu .action-item:not(.disabled) .keybinding', { hasText: 'F5' }).first()
    await keys.waitFor()
    // Drawn at a part of its colour, over the menu. The colour behind it is that of the menu's own box.
    const read = await keys.evaluate((element) => {
      let around: Element | null = element
      while (around && getComputedStyle(around).backgroundColor === 'rgba(0, 0, 0, 0)') around = around.parentElement
      const { color, opacity } = getComputedStyle(element)
      return { color, opacity: Number(opacity), background: around ? getComputedStyle(around).backgroundColor : 'none' }
    })
    const [text, behind] = [colour(read.color), colour(read.background)]
    const mixed = [0, 1, 2].map((part) => text[part] * read.opacity + behind[part] * (1 - read.opacity))
    await page.keyboard.press('Escape')
    await keys.waitFor({ state: 'detached' })
    expect(contrast(`color(srgb ${mixed.join(' ')})`, read.background)).toBeGreaterThanOrEqual(4.5)
  })

  it('has another colour in each theme for all that the app draws but the icons of Object Explorer', async () => {
    const { names, literal } = await page.evaluate(() => {
      // Not the sheets the editor makes as it runs.
      const rules = [...document.styleSheets].filter((sheet) => sheet.href).flatMap((sheet) => [...sheet.cssRules])
      // The app's own rules start with its colours; those before them are the editor's.
      const start = rules.findIndex((rule) => rule instanceof CSSStyleRule && [...rule.style].includes('--chrome'))
      const [colours, ...own] = rules.slice(start) as CSSStyleRule[]
      const all = (rule: CSSRule): CSSRule[] => [rule, ...[...((rule as CSSGroupingRule).cssRules ?? [])].flatMap(all)]
      return {
        names: [...colours.style].filter((name) => name.startsWith('--')),
        literal: own
          .flatMap(all)
          .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
          .filter((rule) => [...rule.style].some((name) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(rule.style.getPropertyValue(name))))
          .map((rule) => rule.selectorText)
      }
    })
    expect(names.length).toBeGreaterThan(20)
    const written = names.map((name) => `var(${name})`)
    const light = await resolved(...written)
    await wear('dark')
    const dark = await resolved(...written)
    await wear('light')
    expect(written.filter((each) => light[each] === dark[each])).toEqual([])
    // Mid-tone fills that read on either background.
    expect(literal.length).toBeGreaterThan(0)
    expect(literal.filter((selector) => !selector.split(', ').every((each) => each.startsWith('.icon-')))).toEqual([])
  })

  it('has the background of the page as that of the window behind it, which shows before the page has drawn', async () => {
    const window = (): Promise<string> =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor().toLowerCase())
    const hex = (text: string): string =>
      `#${colour(text).slice(0, 3).map((part) => Math.round(part * 255).toString(16).padStart(2, '0')).join('')}`
    const seen = new Set<string>()
    for (const theme of ['dark', 'light']) {
      // As the user turns it, so that the window is told too.
      await page.getByRole('button', { name: 'Dark Mode' }).click()
      await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark')
      // Until it is drawn anew, a click on the button asks for the same theme again.
      await expect.poll(() => page.getByRole('button', { name: 'Dark Mode' }).getAttribute('aria-pressed')).toBe(String(theme === 'dark'))
      const { background } = await painted(page.locator('body'))
      await expect.poll(window, { message: theme }).toBe(hex(background))
      seen.add(background)
    }
    expect(seen.size).toBe(2)
  })

  it('frames a grid that the keyboard is in', async () => {
    const slot = page.locator('.result-slot').first()
    expect((await painted(slot, '::after')).border).toBe('none')
    await page.locator('.pane-tab', { hasText: 'Results' }).click()
    await page.keyboard.press('Tab')
    await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toContain('grid')
    const accent = await resolved('var(--accent)')
    expect((await painted(slot, '::after')).border).toBe(`2px ${accent['var(--accent)']}`)
  })
})

describe('the subject of an operator in a plan', () => {
  it('can be read on its box at every share of the time it took, and is dim on one that took none', async () => {
    await type('select * from range(5) as numbers(n) where n > 1')
    await page.keyboard.press('ControlOrMeta+L')
    const box = page.locator('.plan-node', { has: page.locator('.plan-node-subject') }).first()
    await box.waitFor()
    const heated = (heat: number): Promise<void> =>
      box.evaluate((element, share) => (element as HTMLElement).style.setProperty('--plan-heat', share), String(heat))
    await inBothThemes(async (theme) => {
      const backgrounds = new Set<string>()
      for (let step = 0; step <= 20; step++) {
        await heated(step / 20)
        const { text } = await painted(box.locator('.plan-node-subject'))
        const { background } = await painted(box)
        backgrounds.add(background)
        expect(contrast(text, background), `${theme} at heat ${step / 20}`).toBeGreaterThanOrEqual(4.5)
      }
      // The box does turn towards the colour of heat, which is what makes the text on it hard to read.
      expect(backgrounds.size).toBe(21)
      await heated(0)
      const dim = await resolved('var(--text-dim)')
      const { text } = await painted(box.locator('.plan-node-subject'))
      expect(colour(text).map((part) => part.toFixed(2))).toEqual(colour(dim['var(--text-dim)']).map((part) => part.toFixed(2)))
    })
    // The hottest box in the light theme is the orange mixed 70% into white.
    await heated(1)
    const hottest = colour((await painted(box)).background).slice(0, 3)
    expect(hottest.map((part) => Math.floor(part * 255 + 0.01))).toEqual([0xff, 0xb8, 0x76])
  })
})

describe('a contrast theme, which takes the colours of the app away', () => {
  let highlight: string
  beforeAll(async () => {
    await page.emulateMedia({ forcedColors: 'active' })
    highlight = (await resolved('Highlight')).Highlight
  })
  afterAll(() => page.emulateMedia({ forcedColors: null }))

  /** That the first has the highlight of the theme behind it and the second does not. */
  const highlighted = async (marked: Locator, plain: Locator): Promise<void> => {
    expect((await painted(marked)).background).toBe(highlight)
    expect((await painted(plain)).background).not.toBe(highlight)
  }

  it('marks the tab that is showing, of the queries and of the results', async () => {
    await page.locator('.status-bar').hover()
    await highlighted(page.locator('.doc-tab.is-active'), page.locator('.doc-tab:not(.is-active)').first())
    await highlighted(page.locator('.pane-tab.is-active'), page.locator('.pane-tab:not(.is-active)').first())
  })

  it('marks the operator chosen in a plan', async () => {
    const operators = page.locator('.plan-node')
    await operators.nth(1).click()
    await page.locator('.monaco-editor').first().click()
    expect((await painted(page.locator('.plan-node.is-selected'))).outline).toBe(`2px ${highlight}`)
    expect((await painted(operators.nth(0))).outline).toBe('none')
  })

  it('marks the cells that are selected, their column and rows, and the one the selection ends on', async () => {
    await run('select null as a, 1 as b, 2 as c union all select null, 2, 3 union all select null, 3, 4')
    await cell(0, 0).click()
    await page.keyboard.press('Shift+ArrowRight')
    const check = async (): Promise<void> => {
      await highlighted(cell(0, 0), cell(1, 0))
      await highlighted(cell(0, 1), cell(1, 1))
      await highlighted(page.locator('.grid-rownum.is-selected'), page.locator('.grid-rownum:not(.is-selected)').last())
      await highlighted(page.locator('.grid-hcell.is-selected').first(), page.locator('.grid-hcell:not(.is-selected)').last())
    }
    await check()
    expect((await painted(page.locator('.grid-cell.is-focus'))).outline).toMatch(/^2px /)
    expect((await painted(cell(0, 0))).outline).toBe('none')
    await page.locator('.monaco-editor').first().click()
    await check()
  })

  it('marks what the keyboard is on: an item of a menu, and a splitter', async () => {
    await page.locator('.tree-row').first().focus()
    await page.keyboard.press('ContextMenu')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('menuitem')
    const items = page.locator('.context-menu-item')
    await highlighted(items.nth(0), items.nth(1))
    // It goes with the pointer, and there is only the one.
    await items.nth(1).hover()
    await highlighted(items.nth(1), items.nth(0))
    await page.keyboard.press('Escape')

    const splitter = page.getByRole('separator', { name: 'Object Explorer width' })
    expect((await painted(splitter)).background).not.toBe(highlight)
    await page.keyboard.press('Tab')
    await splitter.focus()
    expect((await painted(splitter)).background).toBe(highlight)
  })

  it('marks Actual Plan as pressed, and shows the focus ring on it while the keyboard is there', async () => {
    const button = page.getByRole('button', { name: 'Actual Plan' })
    const other = page.getByRole('button', { name: 'Estimated Plan' })
    await page.locator('.monaco-editor').first().click()
    const off = await painted(button)
    await button.click()
    const on = await painted(button)
    expect(on.border).toContain(highlight)
    expect(off.border).not.toContain(highlight)
    expect(on.outline).toBe(`1px ${highlight}`)
    // The keys are what a focus ring is for.
    await page.getByLabel('Current database').focus()
    await page.keyboard.press('Tab')
    const focused = (what: Locator): Promise<boolean> => what.evaluate((element) => element === document.activeElement)
    for (let step = 0; step < 6 && !(await focused(button)); step++) await page.keyboard.press('Tab')
    const ring = await painted(button)
    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => focused(other)).toBe(true)
    // The same ring as on a button that is not pressed, and not the line that marks this one.
    expect(ring.outline).toBe((await painted(other)).outline)
    expect(ring.outline).toMatch(/^2px /)
    await button.click()
  })

  it('draws the icons of the toolbar and the tree in the colours of the theme, also of what cannot be pressed', async () => {
    const { ButtonText: text, GrayText: gray, CanvasText: canvas } = await resolved('ButtonText', 'GrayText', 'CanvasText')
    /** What an icon is drawn with: its background, the picture on it, and its left and top edges. */
    const drawn = (what: Locator): Promise<{ fill: string; picture: string; left: string; top: string }> =>
      what.evaluate((element) => {
        const { backgroundColor, backgroundImage, borderLeftColor, borderTopColor } = getComputedStyle(element)
        return { fill: backgroundColor, picture: backgroundImage, left: borderLeftColor, top: borderTopColor }
      })
    const execute = page.locator('.glyph-run')
    const cancel = page.locator('.glyph-stop')
    const plan = page.locator('.glyph-plan').first()
    // A triangle: its other edges stay clear.
    expect(await drawn(execute)).toMatchObject({ left: text, top: 'rgba(0, 0, 0, 0)' })
    expect((await drawn(cancel)).fill).toBe(gray)
    expect((await drawn(plan)).picture).toContain(text)
    expect((await drawn(page.locator('.glyph-theme'))).picture).toContain(text)
    expect((await drawn(page.locator('.tree-icon.icon-database').first())).fill).toBe(canvas)
    expect(await page.locator('.tree-row[aria-selected="false"] .tree-caret').first().evaluate((element) => getComputedStyle(element).stroke)).toBe(canvas)

    await type('select count(*) from range(10000000) a, range(10000000) b')
    await page.keyboard.press('F5')
    const button = page.getByRole('button', { name: 'Cancel Executing Query' })
    await expect.poll(() => button.isEnabled()).toBe(true)
    expect((await drawn(cancel)).fill).toBe(text)
    expect((await drawn(execute)).left).toBe(gray)
    expect((await drawn(plan)).picture).toContain(gray)
    expect(await page.locator('.tool-button:disabled').first().evaluate((element) => getComputedStyle(element).opacity)).toBe('1')
    await button.click()
    await status('Query was cancelled.')
  })
})

describe('the editor in a contrast theme', () => {
  afterAll(() => page.emulateMedia({ forcedColors: null }))

  it('has the words and signs of a script as readable as without it', async () => {
    const words = ['select', 'join', 'is', 'not', 'null', "'x'", '1.5', 'count', '*', '-- note']
    /** The contrast of each of the words, once the editor has drawn all of them, and a name in the colour its theme gives those. */
    const drawnWith = async (nameColour: string): Promise<Record<string, number>> => {
      let ratios: Record<string, number> = {}
      await expect
        .poll(async () => {
          const spans = await page
            .locator('.monaco-editor .view-line span span')
            .evaluateAll((all) => all.map((each) => [each.textContent.replaceAll('\u00a0', ' ').trim(), getComputedStyle(each).color]))
          const { background } = await painted(page.locator('.monaco-editor-background').first())
          const colours: Record<string, string> = Object.fromEntries(spans)
          const missing = words.filter((word) => !colours[word])
          if (missing.length === 0) ratios = Object.fromEntries(words.map((word) => [word, contrast(colours[word], background)]))
          return { missing, name: colours.orders }
        })
        .toEqual({ missing: [], name: nameColour })
      return ratios
    }
    await type("select 'x', 1.5, count(*) from orders join shop on 2 is not null -- note")
    await page.keyboard.press('Escape')
    // Each of the editor's four themes has a colour of its own for a name.
    const names = { light: ['rgb(0, 0, 0)', 'rgb(41, 41, 41)'], dark: ['rgb(212, 212, 212)', 'rgb(255, 255, 255)'] }
    await inBothThemes(async (theme) => {
      await page.emulateMedia({ forcedColors: null })
      const plain = await drawnWith(names[theme][0])
      await page.emulateMedia({ forcedColors: 'active' })
      const forced = await drawnWith(names[theme][1])
      for (const word of words) expect(forced[word], `${theme} ${word}`).toBeGreaterThanOrEqual(Math.max(4.5, plain[word]))
    })
  })
})
