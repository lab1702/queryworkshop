// @vitest-environment happy-dom
// What the editor does with what is selected: Format, of a column block or several selections, and the lines of the
// script that a run or a formatted piece is from.
// The editor loads its worker as Vite does.
/// <reference types="vite/client" />
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { scriptLine } from '../src/shared/batches'
import type { FormatOutcome } from '../src/renderer/src/components/Editor'
import type { FormatResult, PieceLine } from '../src/shared/protocol'
import { startPage, stopPage } from './helpers/page'

// The editor's module, for what it does with a selection, needs no more of Monaco than this.
vi.mock('monaco-editor/editor/editor.api.js', () => ({
  editor: { EndOfLinePreference: { LF: 1 } },
  languages: { CompletionItemKind: {} }
}))
vi.mock('monaco-editor/features/register.all.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/sql/register.js', () => ({}))
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({ default: class {} }))

/** The editor's own module, which the page started here has a stand-in for. */
const realEditor = () => vi.importActual<typeof import('../src/renderer/src/components/Editor')>('../src/renderer/src/components/Editor')

afterEach(stopPage)

interface Range {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}
const range = (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number): Range => ({
  startLineNumber,
  startColumn,
  endLineNumber,
  endColumn
})

describe('Format with a column block or several selections', () => {
  let editorModule: Awaited<ReturnType<typeof realEditor>>
  beforeAll(async () => {
    editorModule = await realEditor()
  })

  /** As much of a text model as formatting reads, over `text`. */
  function model(text: string) {
    const lines = text.split('\n')
    const offset = (line: number, column: number): number =>
      lines.slice(0, line - 1).reduce((sum, each) => sum + each.length + 1, 0) + column - 1
    return {
      getValue: () => text,
      getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
      getValueInRange: (r: Range) => text.slice(offset(r.startLineNumber, r.startColumn), offset(r.endLineNumber, r.endColumn)),
      isDisposed: () => false
    }
  }

  /** A formatter that upper-cases what parses, and says a line that ends in a comma does not. */
  function formatter() {
    const asked: string[] = []
    const outcomes: FormatOutcome[] = []
    return {
      asked,
      outcomes,
      formatSql: async (sql: string): Promise<FormatResult> => {
        asked.push(sql)
        return /,$/.test(sql) ? { sql, problems: [{ text: 'Parser Error: syntax error at end of input' }] } : { sql: sql.toUpperCase(), problems: [] }
      },
      onFormatted: (outcome: FormatOutcome) => void outcomes.push(outcome)
    }
  }

  const going = { isCancellationRequested: false }

  const script = 'select a,\n       b\nfrom t\n\nselect 1,\nselect 2'

  it('formats the lines of a column block as one piece, and says how it went once', async () => {
    const format = formatter()
    // A block two columns wide down the first three lines, as Shift+Alt+drag makes, is three selections.
    const box = [range(1, 1, 1, 3), range(2, 1, 2, 3), range(3, 1, 3, 3)]
    const edits = await editorModule.formatSelections(model(script), box, going, format)
    expect(format.asked).toEqual(['select a,\n       b\nfrom t'])
    expect(edits).toEqual([{ range: range(1, 1, 3, 7), text: 'SELECT A,\n       B\nFROM T' }])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
  })

  it('formats selections apart from each other each on its own, and says what happened to all of them', async () => {
    const format = formatter()
    const edits = await editorModule.formatSelections(model(script), [range(6, 1, 6, 9), range(1, 3, 3, 2)], going, format)
    expect(format.asked).toEqual(['select a,\n       b\nfrom t', 'select 2'])
    expect(edits).toEqual([
      { range: range(1, 1, 3, 7), text: 'SELECT A,\n       B\nFROM T' },
      { range: range(6, 1, 6, 9), text: 'SELECT 2' }
    ])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
    // A piece that does not parse is not hidden by the outcome of the one after it.
    const again = formatter()
    await editorModule.formatSelections(model(script), [range(5, 1, 5, 4), range(6, 1, 6, 4)], going, again)
    // Lines next to each other are one piece, as a column block's are.
    expect(again.asked).toEqual(['select 1,\nselect 2'])
    const apart = formatter()
    await editorModule.formatSelections(model(script), [range(5, 1, 5, 4), range(3, 1, 3, 3)], going, apart)
    expect(apart.outcomes).toEqual([{ changed: true, problems: [{ where: 'Line 5: ', text: 'Parser Error: syntax error at end of input' }] }])
  })

  it('leaves a piece that starts inside a string alone, and formats the others', async () => {
    const format = formatter()
    const text = "select 'a\nb'\n\nselect 3"
    const edits = await editorModule.formatSelections(model(text), [range(2, 1, 2, 2), range(4, 1, 4, 2)], going, format)
    expect(format.asked).toEqual(['select 3'])
    expect(edits).toEqual([{ range: range(4, 1, 4, 9), text: 'SELECT 3' }])
    expect(format.outcomes).toEqual([
      { changed: true, problems: [{ where: 'Line 2: ', text: 'The selection starts or ends inside a string or comment.' }] }
    ])
  })

  it('says nothing, and changes nothing, when the text changed while it was being formatted', async () => {
    const format = formatter()
    const edits = await editorModule.formatSelections(model(script), [range(1, 1, 3, 2)], { isCancellationRequested: true }, format)
    expect(edits).toEqual([])
    expect(format.outcomes).toEqual([])
  })

  it('formats every selection that has text in it, also when the cursor is elsewhere, and the script when none has', () => {
    const cursor = range(1, 1, 1, 1)
    const selected = range(5, 1, 8, 3)
    // The cursor is the first selection, and the lines were selected with Alt+drag after it.
    expect(editorModule.formatTarget([cursor, selected])).toEqual([selected])
    expect(editorModule.formatTarget([cursor, range(4, 2, 4, 2)])).toBe('document')
    // A cursor on the line just before the selected lines is beside them, not a part of them.
    expect(editorModule.formatTarget([range(4, 1, 4, 1), selected])).toEqual([selected])
  })

  it('formats a column block drawn over a blank line as one piece, as the statement it is', async () => {
    const text = 'select a,\n\nfrom t\n\nselect 2'
    // Shift+Alt+drag from the start of line 1 to line 3 puts an empty cursor on the blank line between.
    const box = [range(1, 1, 1, 4), range(2, 1, 2, 1), range(3, 1, 3, 4)]
    const target = editorModule.formatTarget(box)
    expect(target).toEqual(box)
    const format = formatter()
    // Monaco's Format Selection hands the blank line's cursor over as the whole of its (empty) line.
    const edits = await editorModule.formatSelections(model(text), target as Range[], going, format)
    expect(format.asked).toEqual(['select a,\n\nfrom t'])
    expect(edits).toEqual([{ range: range(1, 1, 3, 7), text: 'SELECT A,\n\nFROM T' }])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
    // A cursor left on a line apart from the block is still let go.
    expect(editorModule.formatTarget([range(5, 3, 5, 3), ...box])).toEqual(box)
  })
})

describe('the lines of what is selected', () => {
  const lines = ['-- one', '-- two', 'select 1', 'GO', 'select nope', 'GO', 'select 7 GO']
  /** As much of the editor's text as the page reads. */
  const model = {
    getValue: () => lines.join('\r\n'),
    getEOL: () => '\r\n',
    isDisposed: () => false,
    getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
    getValueInRange: ({ startLineNumber, startColumn, endLineNumber, endColumn }: Range, eol?: number) =>
      lines
        .slice(startLineNumber - 1, endLineNumber)
        .map((line, index, all) => line.slice(index === 0 ? startColumn - 1 : 0, index === all.length - 1 ? endColumn - 1 : undefined))
        .join(eol === undefined ? '\r\n' : '\n')
  }

  it("are the script's, for one selection and for several", async () => {
    const { selectedText } = await realEditor()
    // Nothing is selected: the whole script, whose lines are its own.
    expect(selectedText(model, [range(3, 2, 3, 2)])).toEqual({ sql: lines.join('\r\n') })
    const one = selectedText(model, [range(3, 1, 5, 12)])
    expect(one.sql).toBe('select 1\r\nGO\r\nselect nope')
    expect(scriptLine(3, one.pieces)).toBe(5)
    // Made in any order, two of them on one line, and with a cursor beside them.
    const several = selectedText(model, [range(7, 10, 7, 12), range(2, 1, 2, 1), range(7, 1, 7, 9), range(3, 1, 4, 3)])
    expect(several.sql.split('\r\n')).toEqual(['select 1', 'GO', 'select 7', 'GO'])
    expect([1, 2, 3, 4].map((line) => scriptLine(line, several.pieces))).toEqual([3, 4, 7, 7])
  })

  it('go with a run, and with each piece that is formatted', async () => {
    const app = await startPage()
    const pieces = [{ line: 1, script: 3 }]
    app.editor.handle.getRunText = () => ({ sql: 'select 1', pieces })
    await app.command('execute')
    expect(app.runs()[0].pieces).toEqual(pieces)
    void app.editor.props().formatSql('select 1', pieces)
    expect(app.sent.at(-1)).toMatchObject({ type: 'format', sql: 'select 1', pieces })

    const { formatSelections } = await realEditor()
    const asked: (PieceLine[] | undefined)[] = []
    const formatter = {
      formatSql: async (sql: string, from?: PieceLine[]): Promise<FormatResult> => {
        asked.push(from)
        return { sql, problems: [] }
      },
      onFormatted: () => undefined
    }
    await formatSelections(model, [range(3, 1, 3, 4), range(5, 1, 6, 3)], { isCancellationRequested: false }, formatter)
    expect(asked).toEqual([[{ line: 1, script: 3 }], [{ line: 1, script: 5 }]])
  })
})
