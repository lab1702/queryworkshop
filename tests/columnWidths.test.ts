// @vitest-environment happy-dom
// How wide the columns of a grid are: they grow for the rows that come, and are fitted, or sized by hand, on request.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_AUTO_WIDTH, MAX_FIT_WIDTH, characterWidths, fittingWidth } from '../src/renderer/src/columnFit'
import { autoColumnWidth, grownWidths, rowsToMeasure } from '../src/renderer/src/components/Grid'
import type { CellValue, ColumnInfo } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)
afterEach(() => vi.restoreAllMocks())

const columns: ColumnInfo[] = [
  { name: 'id', type: 'BIGINT', align: 'right' },
  { name: 'code', type: 'VARCHAR', align: 'left' }
]

describe('columns that grow', () => {
  const rows: CellValue[][] = [[1, 'C1'], [120000, 'C120000'], [2, 'x'.repeat(500)]]
  const widths = columns.map((column, c) => autoColumnWidth(column, c, rows.slice(0, 1)))

  it('are as wide as if the longer value had been there from the start, up to the same most', () => {
    expect(grownWidths(widths, columns, rows, [1])).toEqual(columns.map((column, c) => autoColumnWidth(column, c, rows.slice(1, 2))))
    expect(grownWidths(widths, columns, rows, [2])[1]).toBe(autoColumnWidth(columns[1], 1, rows))
  })

  it('never shrink, and are left as they were when nothing is too long', () => {
    const grown = grownWidths(widths, columns, rows, [1])
    expect(grownWidths(grown, columns, rows, [0])).toBe(grown)
    expect(grownWidths(widths, columns, rows, [7])).toBe(widths)
  })

  it('grow further when they were fitted', () => {
    const long = grownWidths(widths, columns, rows, [2], 0, 2, (column) => (column === 1 ? MAX_FIT_WIDTH : MAX_AUTO_WIDTH))
    expect(long[1]).toBe(MAX_FIT_WIDTH)
    expect(grownWidths(widths, columns, rows, [2])[1]).toBe(MAX_AUTO_WIDTH)
  })

  it('are only looked at where asked', () => {
    const [id, code] = grownWidths(widths, columns, rows, [1], 1, 2)
    expect(id).toBe(widths[0])
    expect(code).toBeGreaterThan(widths[1])
  })

  it('go by all of the first rows and a few of those after them, always the last', () => {
    expect(rowsToMeasure(0, 3)).toEqual([0, 1, 2])
    expect(rowsToMeasure(3, 3)).toEqual([])
    const all = rowsToMeasure(0, 200_000)
    expect(all).toContain(199)
    expect(all).toContain(199_999)
    expect(all.length).toBeLessThanOrEqual(220)
    expect(rowsToMeasure(2000, 2001)).toEqual([2000])
  })
})

describe('the width a column is fitted to', () => {
  const ten = (): number => 10

  it('is that of the widest text, by its characters, up to a most', () => {
    expect(fittingWidth(['ab', 'abcd', 'a'], ten)).toBe(40 + 15)
    expect(fittingWidth(['iiii', 'W'], (character) => (character === 'W' ? 90 : 3))).toBe(90 + 15)
    expect(fittingWidth([], ten)).toBe(15)
    expect(fittingWidth(['a', 'x'.repeat(5000)], ten)).toBe(MAX_FIT_WIDTH)
  })

  it('goes on from the next stop after a tab, or the one after that when it is right there', () => {
    expect(fittingWidth(['a\tb'], ten)).toBe(90 + 15)
    expect(fittingWidth(['\t\tb'], ten)).toBe(170 + 15)
    expect(fittingWidth(['12345678\tb'], ten)).toBe(170 + 15)
    expect(fittingWidth(['i\tb'], (character) => (character === 'i' ? 76 : 10))).toBe(170 + 15)
  })

  it('goes up to another most when told so', () => {
    expect(fittingWidth(['x'.repeat(50)], ten, 300)).toBe(300)
    expect(fittingWidth(['x'.repeat(20)], ten, 300)).toBe(215)
  })

  it('counts an accent, the skin tone of an emoji and a character that is not drawn as nothing, and an emoji once', () => {
    const widthOf = characterWidths('12px sans-serif')
    const width = (text: string): number => fittingWidth([text], widthOf)
    expect(width('e\u0301te\u0301')).toBe(width('ete'))
    expect(width('👍🏽')).toBe(width('👍'))
    expect(width('👍')).toBe(width('x'))
    expect(width('a\u200bb\ufe0f')).toBe(width('ab'))
  })

  it('measures characters that are drawn as one together, and only those', () => {
    const asked = (text: string): string[] => {
      const parts: string[] = []
      fittingWidth([text], (part) => (parts.push(part), 10))
      // The first one asked for is the space, for the tabs.
      return parts.slice(1)
    }
    expect(asked('⚠\ufe0f Late')).toEqual(['⚠\ufe0f', ' ', 'L', 'a', 't', 'e'])
    expect(asked('❤\ufe0f❤\ufe0f❤')).toEqual(['❤\ufe0f', '❤\ufe0f', '❤'])
    expect(asked('1\ufe0f\u20e32')).toEqual(['1\ufe0f\u20e3', '2'])
    expect(asked('ﾄﾞｱﾊﾟ')).toEqual(['ﾄﾞ', 'ｱ', 'ﾊﾟ'])
    expect(asked('👨\u200d👩\u200d👧👨')).toEqual(['👨\u200d👩\u200d👧', '👨'])
    expect(asked('👩🏽\u200d💻👍🏽🏽')).toEqual(['👩🏽\u200d💻', '👍🏽', '🏽'])
    expect(asked('🇩🇪🇫🇷🇩')).toEqual(['🇩🇪', '🇫🇷', '🇩'])
    // A tab still goes to its stop beside them.
    expect(fittingWidth(['⚠\ufe0f\tb'], ten)).toBe(90 + 15)
  })

  it('takes only the start of a long text apart when that fills the room, and all of it when not', () => {
    const match = vi.spyOn(String.prototype, 'match')
    const taken = (text: string): { width: number; most: number } => {
      match.mockClear()
      const width = fittingWidth([text], (part) => (part === '\u200b' ? 0 : 10))
      return { width, most: Math.max(...match.mock.contexts.map((part) => String(part).length)) }
    }
    const long = taken('👍🏽 '.repeat(200))
    expect(long.width).toBe(MAX_FIT_WIDTH)
    expect(long.most).toBeLessThan(500)
    expect(taken('\u200b'.repeat(600) + '👍🏽 ok')).toEqual({ width: 40 + 15, most: 607 })
  })

  it('takes the figures to be as wide as the 0, but not a key with a figure on it', () => {
    const measured: string[] = []
    const context = { font: '', measureText: (text: string) => (measured.push(text), { width: text.length }) }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
    fittingWidth(['71\ufe0f\u20e3'], characterWidths('12px sans-serif'))
    expect(measured).toEqual([' ', '0', '1\ufe0f\u20e3'])
  })

  it('is worked out where the font cannot be measured too', () => {
    expect(characterWidths('12px sans-serif')('a')).toBeGreaterThan(0)
  })
})

describe('the columns of a grid in the page', () => {
  const start = async () => {
    const app = await startPage()
    await app.result([[1], [2]])
    const header = (): HTMLElement => app.one('.grid-hcell')
    const width = (): number => Number.parseFloat(header().style.width)
    const say = (type: string, how: MouseEventInit = {}, on: Element = header()): Promise<void> => {
      on.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...how }))
      return settle()
    }
    return { app, header, width, say }
  }

  it('grow as longer values arrive', async () => {
    const { app, width } = await start()
    const before = width()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    const send = (from: number, count: number): Promise<void> =>
      app.say({ type: 'rows', tabId, runId, resultId: 0, rows: Array.from({ length: count }, (_, at) => [from + at]) })
    await send(0, 1000)
    expect(width()).toBe(before)
    await send(123_456_000, 1000)
    expect(width()).toBeGreaterThan(before)
    await app.end()
  })

  it('grow after they were fitted while rows are still coming', async () => {
    const { app, width, say } = await start()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[1]] })
    await say('dblclick', {}, app.one('.grid-resizer'))
    const fitted = width()
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[123_456_789]] })
    expect(width()).toBeGreaterThan(fitted)
    await app.end()
  })

  it('do not grow under the pointer while it drags over the cells, but once it is let go', async () => {
    const { app, width, say } = await start()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[1]] })
    const before = width()
    await say('mousedown', { buttons: 1 }, app.one('.grid-cell'))
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [[123_456_789]] })
    expect(width()).toBe(before)
    window.dispatchEvent(new MouseEvent('mouseup'))
    await settle()
    expect(width()).toBeGreaterThan(before)
    await app.end()
  })

  it('are fitted by a double click on the edge, Alt+Enter and Fit Column, and in the next run grow from there', async () => {
    const { app, header, width, say } = await start()
    const auto = width()
    const fits: (() => Promise<unknown>)[] = [
      () => say('dblclick', {}, app.one('.grid-resizer')),
      async () => {
        await say('mousedown')
        app.one('.grid').focus()
        await app.press('Enter', { altKey: true })
        // Not View Value, which is Enter without Alt.
        expect(app.host.querySelector('dialog')).toBeNull()
      },
      async () => {
        await say('contextmenu')
        await app.click([...app.host.querySelectorAll('[role="menuitem"]')].find((each) => each.textContent === 'Fit Column')!)
      }
    ]
    app.one('.grid').focus()
    await say('mousedown')
    for (const fit of fits) {
      await app.press('ArrowRight', { altKey: true })
      const wider = width()
      await fit()
      expect(width()).toBeLessThan(wider)
      expect(width()).toBeLessThan(auto)
    }
    const fitted = width()
    await app.result([[3], [2]])
    expect(header().isConnected).toBe(true)
    expect(width()).toBe(fitted)
    await app.result([[123456789012], [2]])
    expect(width()).toBe(fittingWidth(['123456789012'], characterWidths('12px sans-serif')))
    // One the user then sizes stays as it is.
    app.one('.grid').focus()
    await say('mousedown')
    await app.press('ArrowLeft', { altKey: true })
    const sized = width()
    await app.result([[12345678901234567890n.toString()], [2]])
    expect(width()).toBe(sized)
    // Only a header's menu has it.
    await say('contextmenu', {}, app.one('.grid-cell'))
    expect([...app.host.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent)).not.toContain('Fit Column')
  })
})
