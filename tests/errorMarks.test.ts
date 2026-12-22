// @vitest-environment happy-dom
// The errors of a run, underlined in the script: what of a line is, and for how long. And what is said of a script
// that could not be formatted, whose line can be gone to.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { asMarkdown, errorMark, errorMarks } from '../src/renderer/src/errorMarks'
import { linkedText } from '../src/renderer/src/places'
import { formattedNotice } from '../src/renderer/src/state/notices'
import type { ScriptPlace } from '../src/shared/protocol'
import { startPage, stopPage } from './helpers/page'

afterEach(stopPage)

/** An error as DuckDB words it, at a piece of a line of `script`, with `marks` under it. */
function errorAt(script: string, piece: string, marks = 1): { text: string; place: ScriptPlace } {
  const lines = script.split('\n')
  const line = lines.findIndex((each) => each.includes(piece)) + 1
  const index = lines[line - 1].indexOf(piece)
  const shown = `LINE ${line}: ${lines[line - 1]}`
  const under = ' '.repeat(shown.length - lines[line - 1].length + index) + '^'.repeat(marks)
  return { text: `Binder Error: no such thing\n\n${shown}\n${under}`, place: { line, column: index + 1 } }
}

describe('what is underlined', () => {
  const marked = (script: string, piece: string, marks?: number, now = script): string | null => {
    const mark = errorMark(errorAt(script, piece, marks), script, now)
    return mark && now.split('\n')[mark.line - 1].slice(mark.column - 1, mark.end - 1)
  }

  it('is what the marks are under, or the word or sign at the one mark', () => {
    expect(marked('select 1;\nselec 1 from', 'selec 1', 5)).toBe('selec')
    expect(marked('select citi from t', 'citi')).toBe('citi')
    expect(marked('select c.citi, 1 from t', 'c.citi')).toBe('c.citi')
    expect(marked('select "a b"."c", 1', '"a b"')).toBe('"a b"."c"')
    expect(marked("select 'it''s', 1", "'it")).toBe("'it''s'")
    expect(marked('select city,, email', ', email')).toBe(',')
    expect(marked('select größe from t', 'größe', 5)).toBe('größe')
  })

  it('is the last word where the text ends before the error', () => {
    const mark = errorMark({ text: 'Parser Error: end\n\nLINE 1: select a from \n                       ^', place: { line: 1, column: 15 } }, 'select a from ', 'select a from ')
    expect(mark).toMatchObject({ line: 1, column: 10, end: 14 })
  })

  it.each([
    ['a text with no closing quote', `'${'xa1'.repeat(4_000_000)}`, 1],
    ['a text of doubled quotes', `'${"''".repeat(4_000_000)}'`, null],
    ['a name in quotes', `"${'n'.repeat(9_000_000)}"`, null],
    ['a name', 'ñ'.repeat(9_000_000), null]
  ])('is found in a line of millions of characters: %s', (_what, long, length) => {
    const script = `select ${long}`
    const mark = errorMark({ text: 'Parser Error: no\n\nLINE 1: ...\n        ^', place: { line: 1, column: 8 } }, script, script)
    expect(mark).toMatchObject({ column: 8, end: 8 + (length ?? long.length) })
  }, 60_000)

  it('is the last word of a long line that ends before the error', () => {
    // Each of these words would be gone through to the end of the line from each of its characters.
    const script = `${'a'.repeat(300_000)}; ${'b'.repeat(300_000)}`
    const mark = errorMark({ text: 'Parser Error: end\n\nLINE 1: ...\n        ^', place: { line: 1, column: script.length + 1 } }, script, script)
    expect(mark).toMatchObject({ column: 300_003, end: 600_003 })
  })

  it('is left out for an error it cannot be worked out for, and not for the others', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const good = errorAt('select citi', 'citi')
    const bad = { place: good.place, get text(): string { throw new RangeError('Maximum call stack size exceeded') } }
    expect(errorMarks([bad, good], 'select citi', 'select citi')).toMatchObject([{ column: 8, end: 12 }])
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
  })

  it('is on the line where that is now, and nothing once the line has been edited', () => {
    expect(marked('select 1;\nselect citi', 'citi', 1, '-- why\nselect 1;\nselect citi')).toBe('citi')
    expect(marked('select 1;\nselect citi', 'citi', 1, 'select 1;\nselect city')).toBeNull()
  })

  it('is nothing for an error that only its statement is known of', () => {
    const place = { line: 1, column: 1 }
    expect(errorMark({ text: 'Statement starting at line 1:\nConstraint Error: Duplicate key', place }, 'insert', 'insert')).toBeNull()
    expect(errorMark({ text: 'IO Error: gone' }, 'select 1', 'select 1')).toBeNull()
  })

  it('is said of without the line, but with the hint, as it is', () => {
    const { text, place } = errorAt('select top 1', 'top')
    expect(errorMark({ text: `${text}\n\nHint: LIMIT.`, place }, 'select top 1', 'select top 1')?.text).toBe('Binder Error: no such thing\n\nHint: LIMIT.')
    expect(asMarkdown('a_b *c*\n<i>')).toBe('a\\_b \\*c\\*\\\n\\<i\\>')
  })
})

describe('the marks in a text', () => {
  let monaco: typeof import('monaco-editor/editor/editor.api.js')
  let marks: typeof import('../src/renderer/src/modelMarks')
  beforeAll(async () => {
    monaco = await import('monaco-editor/editor/editor.api.js')
    marks = await import('../src/renderer/src/modelMarks')
  }, 60_000)
  const start = (text: string, ...pieces: string[]) => {
    const model = monaco.editor.createModel(text, 'plaintext')
    marks.addErrorMarks(model, pieces.map((piece) => ({ line: 1, column: text.indexOf(piece) + 1, end: text.indexOf(piece) + piece.length + 1, text: 'no' })))
    const shown = (): string[] =>
      model.getAllDecorations().filter(({ options }) => options.className === 'squiggly-error').map(({ range }) => model.getValueInRange(range))
    const edit = (from: number, to: number, put: string): void => model.applyEdits([{ range: new monaco.Range(1, from, 1, to), text: put }])
    return { model, shown, edit }
  }

  it('go with the text around them, and each is gone once it is edited itself', () => {
    const { model, shown, edit } = start('select aa, bb', 'aa', 'bb')
    expect(shown()).toEqual(['aa', 'bb'])
    edit(1, 1, '  ')
    model.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: '\n' }])
    expect(shown()).toEqual(['aa', 'bb'])
    // Typed right after it, which makes another word of it.
    model.applyEdits([{ range: new monaco.Range(2, 12, 2, 12), text: 'x' }])
    expect(shown()).toEqual(['bb'])
    model.setValue('other')
    expect(shown()).toEqual([])
  })

  it('are gone by what is taken away beside them, and all at once when they are to be', () => {
    const { model, shown, edit } = start('select a,, b', ', b', 'select')
    edit(9, 10, '')
    expect(shown()).toEqual(['select'])
    marks.clearErrorMarks(model)
    expect(shown()).toEqual([])
    marks.clearErrorMarks(model)
  })
})

describe('the page', () => {
  it('has the editor mark each error once, and none once the next run starts', async () => {
    const app = await startPage()
    const { markErrors } = app.editor.handle
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    const error = errorAt('select 1', '1')
    await app.say({ type: 'message', tabId, runId, severity: 'info', text: '(1 row)' })
    await app.say({ type: 'message', tabId, runId, severity: 'error', ...error })
    await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'Rolled back.' })
    await app.end({ status: 'error' })
    const made = markErrors.mock.calls.filter(([, given]) => given !== null)
    expect(made).toEqual([[tabId, { script: expect.any(String), errors: [expect.objectContaining(error)] }]])
    markErrors.mockClear()
    await app.command('estimatedPlan')
    expect(markErrors.mock.calls).toEqual([[tabId, null]])
  })

  it('stays when the editor fails to mark an error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = await startPage()
    app.editor.handle.markErrors.mockImplementation(() => { throw new RangeError('Maximum call stack size exceeded') })
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId, runId, severity: 'error', ...errorAt('select 1', '1') })
    await app.end({ status: 'error' })
    expect(app.one('.message.is-error').textContent).toContain('no such thing')
    expect(logged).toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe('a script that could not be formatted', () => {
  const script = 'select 1;\nselect 2;\nselect city,, email'
  const { text, place } = errorAt(script, ', email')
  const problem = { text: text.replace('Binder Error: no such thing', 'Failed to extract statements: Parser Error: syntax error at or near ","'), place }

  it('is said of by its line, once, with the line under it', () => {
    const notice = formattedNotice({ changed: false, problems: [problem], script, tabId: 'a' })
    expect(notice.text).toBe('Not formatted: line 3: syntax error at or near ","')
    expect(notice.detail).toBe(`LINE 3: select city,, email\n${' '.repeat(20)}^`)
    expect(notice.places).toEqual({ tabId: 'a', script, at: [place] })
  })

  it('says all the problems, and those without a line by what they are of', () => {
    const other = { where: 'Batch starting at line 7: ', text: 'formatting would change more.' }
    expect(formattedNotice({ changed: true, problems: [other] })).toEqual({ text: `Partly formatted: ${other.where}${other.text}`, error: true })
    const both = formattedNotice({ changed: true, problems: [problem, other], script })
    expect(both.text).toMatch(/^Partly formatted: line 3: /)
    expect(both.detail).toMatch(/^LINE 3: [^]*\n\nBatch starting at line 7: formatting would change more\.$/)
  })

  it('has the lines cut out of the text to go to, in their order', () => {
    const places = [{ line: 3, column: 1 }, { line: 9, column: 2 }]
    const pieces = linkedText('one\n\nLINE 3: a\ntwo\n\nLINE 9: b', places)
    expect(pieces.map((piece) => piece.text)).toEqual(['one\n\n', 'LINE 3', ': a\ntwo\n\n', 'LINE 9', ': b'])
    expect(pieces.flatMap((piece) => piece.place ?? [])).toEqual(places)
  })

  it('goes to the place from the panel, which closes', async () => {
    const app = await startPage()
    app.editor.props().onFormatted({ changed: false, problems: [problem], script, tabId: app.tabs()[0].id })
    await vi.waitFor(() => expect(app.status()).toMatch(/^Not formatted: line 3: /))
    await app.click(app.one('.status-text button'))
    const link = app.one('.notice-detail [role="link"]')
    expect(link.textContent).toBe('LINE 3')
    await app.click(link)
    expect(app.host.querySelector('.notice-detail')).toBeNull()
    expect(app.editor.handle.goTo.mock.calls).toEqual([[place, script]])
  })

  it('goes there in the query window it is about, which comes to the front, and nowhere once that is closed', async () => {
    const app = await startPage()
    const about = app.tabs()[0].id
    await app.command('newQuery')
    const other = app.editor.props().activeId
    expect(other).not.toBe(about)
    const open = async (tabId: string): Promise<void> => {
      app.editor.props().onFormatted({ changed: false, problems: [problem], script, tabId })
      await vi.waitFor(() => expect(app.status()).toMatch(/^Not formatted: line 3: /))
      await app.click(app.one('.status-text button'))
    }
    let front = ''
    app.editor.handle.goTo.mockImplementation(() => void (front = app.editor.props().activeId))
    await open(about)
    await app.click(app.one('.notice-detail [role="link"]'))
    expect(app.editor.handle.goTo.mock.calls).toEqual([[place, script]])
    // Already as it was asked to go there.
    expect(front).toBe(about)

    await open('closed')
    expect(app.one('.notice-detail-text').textContent).toContain('LINE 3')
    expect(app.host.querySelector('.notice-detail [role="link"]')).toBeNull()
  })
})
