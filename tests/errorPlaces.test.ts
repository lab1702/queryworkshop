/** Where in a script an error is said to be, for each statement and not only the first. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { errorMark } from '../src/renderer/src/errorMarks'
import type { RunEvent, RunRequest } from '../src/shared/protocol'
import { statementPieces } from '../src/shared/plans'
import { messages } from './helpers/engineSession'

let session: EngineSession
let runs = 0

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})
afterEach(() => session.close())

async function run(sql: string, tabId = 'tab', more: Partial<RunRequest> = {}): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: `run-${++runs}`, sql, ...more }, (event) => events.push(event))
  return events
}

const errorsOf = (events: RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.text] : []))

/** What the one error of a script says of its place: the line's number, its text, and what the mark is under. */
async function placeOf(sql: string): Promise<{ line: number; text: string; marked: string } | null> {
  const errors = errorsOf(await run(sql))
  expect(errors).toHaveLength(1)
  const found = /\nLINE (\d+): ([^\n]*)\n( *)(\^+)/.exec(errors[0])
  if (!found) return null
  const [, line, text, before, mark] = found
  const from = before.length - `LINE ${line}: `.length
  return { line: Number(line), text: text.trim(), marked: text.slice(from, from + mark.length) }
}

describe('an error in a later statement of a script', () => {
  it('is on the line of the script it is on, with the mark under it', async () => {
    expect(await placeOf('select 1;\nselect a,\n  bb\nfrom range(3) t(a)')).toEqual({ line: 3, text: 'bb', marked: 'bb' })
    expect(await placeOf('select 1;\n\nselect *\nfrom nosuch')).toEqual({ line: 4, text: 'from nosuch', marked: 'nosuch' })
  })

  it('is placed also far down, after comments, strings and line ends of other kinds', async () => {
    const script = "select 'a;\nb'; -- one; two\r\n/* three;\r\n*/ select 2;\r\n\r\nselect 3;\r\n  select\r\n  nope from range(3) t(a);\r\nselect 4"
    expect(await placeOf(script)).toEqual({ line: 8, text: 'nope from range(3) t(a)', marked: 'nope' })
  })

  it('is marked where it is on a line that holds other statements, whatever characters are before it', async () => {
    const place = await placeOf("select 'é🦆'; select nope from range(3) t(a)")
    expect(place).toMatchObject({ line: 1, marked: 'nope' })
  })

  it('keeps the place of an error in the first statement, and of a syntax error', async () => {
    expect(await placeOf('select a,\n  bb\nfrom range(3) t(a);\nselect 1')).toMatchObject({ line: 2, marked: 'bb' })
    expect(await placeOf('select 1;\nselect 2;\nselec 3')).toMatchObject({ line: 3, marked: 'selec' })
  })

  it('is placed also when it comes as the statement runs, on data', async () => {
    await run("create table t as select 1 as i, 'n/a' as s")
    expect(await placeOf('select 1;\n\nselect 2;\nselect i,\n  s::int\nfrom t')).toEqual({ line: 5, text: 's::int', marked: 's::int'.slice(1) })
    expect(await placeOf('select 1;\n\ninsert into t\nselect s::int, s from t')).toMatchObject({ line: 4, marked: '::int' })
    const wide = 'create or replace table a as select 1 as x;\n\n\n\n\n\n\n\nselect i,\n  cast(s as date) as d,\n  i + 2 as later\nfrom t\norder by i'
    // The line has two digits where DuckDB counted one, and the mark is still under it.
    expect(await placeOf(wide)).toEqual({ line: 10, text: 'cast(s as date) as d,', marked: 'cast(s as date)' })
  })

  it('has the place it would have alone, or none, when it is in a text that is not in the script', async () => {
    await run('create table gone(x int); create view v as select x, 1 as one, 2 as two from gone; drop table gone')
    expect(await placeOf('select 1 as first_one, 2 as second_one, 3 as third_one;\nselect 1;\nselect * from v')).toBeNull()
  })

  it('leaves alone what an error says of lines itself', async () => {
    const [error] = errorsOf(await run("select 1;\n\nselect error('see\nLINE 9: x\n        ^')"))
    expect(error).toContain('see\nLINE 9: x\n        ^')
  })

  it('of a PIVOT is marked where it is', async () => {
    expect(await placeOf('select 1;\nselect 2;\npivot (select * from nosuch)\n on s using sum(i)')).toMatchObject({ line: 3, marked: 'nosuch' })
  })

  it('has no place when that is in a text DuckDB made of the statement', async () => {
    await run("create table t as select 1 as i, 'a' as s")
    expect(await placeOf('select 1;\n\nselect 2;\npivot t on s\nusing sum(\n\n\nnope)')).toBeNull()
    expect(await placeOf("select 1;\npragma\n\n table_info(\n'nosuch')")).toBeNull()
  })

  it('has the same line in an estimated plan', async () => {
    const events: RunEvent[] = []
    await run('create table t(i int)')
    await session.run({ type: 'run', tabId: 'tab', runId: `run-${++runs}`, sql: 'select 1;\n\nexplain select\n nope\nfrom t;\nselect zz from t', plan: 'estimated' }, (event) => events.push(event))
    const errors = errorsOf(events)
    expect(errors).toHaveLength(2)
    expect(errors[0]).toMatch(/\nLINE 4: {2}nope\n {9}\^{4}$/)
    expect(errors[1]).toMatch(/\nLINE 6: select zz from t\n {15}\^\^$/)
  })

  it('takes no longer to be told, however slow what it reads is to answer: it is asked once', async () => {
    let asked = 0
    const server = createServer((_request, response) => {
      asked++
      response.writeHead(404).end()
    })
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    try {
      const { port } = server.address() as AddressInfo
      const count = async (sql: string): Promise<number> => {
        asked = 0
        await run(sql)
        return asked
      }
      const address = `select * from read_csv('http://127.0.0.1:${port}/x.csv')`
      expect(await count(`select 1;\n${address}`)).toBe(await count(address))
    } finally {
      server.close()
    }
  })

  it("has the script's own line where there are several batches", async () => {
    const [error] = errorsOf(await run('select 1\nGO\nselect 2;\nselect * from nosuch'))
    expect(error).toMatch(/^Catalog Error: [^]*\nLINE 4: select \* from nosuch\n/)
  })

  it('stops the script as before, with what ran before it done', async () => {
    const events = await run('create table t(i int);\ninsert into t values (1);\nselect zz from t;\ninsert into t values (2)')
    expect(events.at(-1)).toMatchObject({ type: 'runEnd', status: 'error' })
    const after = await run('select count(*)::int from t')
    expect(after.flatMap((event) => (event.type === 'rows' ? event.rows : []))).toEqual([[1]])
  })

  it('leaves a transaction as the error alone does: failed, and to be rolled back', async () => {
    expect(await placeOf('begin;\ncreate table t(i int);\nselect zz\nfrom t')).toMatchObject({ line: 3, marked: 'zz' })
    expect(await session.openTransaction('tab')).toBe(true)
    expect(errorsOf(await run('rollback'))).toEqual([])
    expect(errorsOf(await run('create table t(i int)'))).toEqual([])
  })
})

describe('an error on a line with blanks other than plain ones, as text from a web page has', () => {
  /** What is underlined in the editor for the one error of a script, and whether the link of its line goes there. */
  async function underlined(sql: string): Promise<{ text: string; atName: boolean }> {
    const found = (await run(sql)).flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event] : []))
    expect(found).toHaveLength(1)
    const mark = errorMark(found[0], sql, sql)!
    const line = sql.split('\n')[mark.line - 1]
    return { text: line.slice(mark.column - 1, mark.end - 1), atName: found[0].place!.column - 1 === line.indexOf('citi') }
  }
  const right = { text: 'citi', atName: true }

  it.each([
    ['no-break', '\u00a0'],
    ['em', '\u2003'],
    ['zero-width', '\u200b'],
    ['ideographic', '\u3000'],
    ['word joiner', '\u2060']
  ])('is at the name, with %s spaces for blanks', async (_name, blank) => {
    const from = '(select 1 a, 2 b)'
    expect(await underlined(`select a, b, citi from ${from}`.replaceAll(' ', blank))).toEqual(right)
    expect(await underlined(`select 1;\nselect${blank}a,\n${blank}${blank}b, citi from ${from}`)).toEqual(right)
    // In quotes DuckDB leaves them as they are, and a wide character or an emoji is counted as two.
    expect(await underlined(`select${blank}'${blank}漢👨‍👩‍👧${blank}',${blank}\tciti from ${from}`)).toEqual(right)
  })

  it('is at the name also on a long line, of which DuckDB shows a part', async () => {
    for (const count of [40, 41, 42, 43]) {
      const many = Array.from({ length: count }, (_, i) => `${i}`).join(',\u2003')
      expect(await underlined(`select\u00a0${many},\u00a0citi,\u00a0${many} from (select 1 a)`)).toEqual(right)
    }
  })
})

describe('the statements of a script', () => {
  const rows = (events: RunEvent[]) => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))

  it('are each run once, whatever is in the names in backticks', async () => {
    await run('create table log(s varchar)')
    const events = await run("create table odd(`a;b` int);\ninsert into log values ('once');\nselect 1 as `Bob's`;\nselect 2 as `Ann's`")
    expect(events.at(-1)).toMatchObject({ status: 'ok' })
    expect(rows(events)).toEqual([[1], [2]])
    expect(rows(await run('select * from log'))).toEqual([['once']])
  })

  it('are all read before the first is run: a setting that changes how SQL is read is for the next script', async () => {
    expect(rows(await run('set integer_division = true; select 7/2'))).toEqual([[3.5]])
    expect(rows(await run('select 7/2'))).toEqual([[3]])
  })

  it('are none of them run when one of them cannot be read', async () => {
    expect(errorsOf(await run('create table made(i int);\nselect 1;\nselec 3'))).toHaveLength(1)
    expect(errorsOf(await run('select * from made'))).toHaveLength(1)
  })
})

describe('a query that changes something when it runs', () => {
  const sources = (events: RunEvent[]) => events.flatMap((event) => (event.type === 'resultStart' ? [event.source] : []))

  it('is told apart, as its result cannot be saved by running it again', async () => {
    await run('create table t(i int); create sequence sq')
    const events = await run(
      "with x as (insert into t values (1) returning i) select * from x; select nextval('sq') as n; select i as nextval, 'nextval(' as inserted from t"
    )
    expect(sources(events).map((source) => source?.changes)).toEqual([true, true, undefined])
  })
})

describe('statementPieces', () => {
  it('says where in the batch the text of each statement begins', () => {
    const batch = "  select 1;\n-- why\nselect ';' ;; \n\u00a0select 3"
    const pieces = statementPieces(batch)
    expect(pieces.map((piece) => piece.text)).toEqual(['select 1', "-- why\nselect ';'", 'select 3'])
    for (const { text, start } of pieces) expect(batch.slice(start, start + text.length)).toBe(text)
    expect(pieces.map(({ start, stop }) => batch.slice(start, stop))).toEqual(['select 1;', "-- why\nselect ';' ;", 'select 3'])
  })
})

describe('the line of an error, where only what was selected is run or formatted', () => {
  // Lines 5 to 7 of the script, and after them lines 20 to 22.
  const sql = 'select 1\nGO\nselect from from\nGO\nselect 2\nGO\nselect from from'
  const pieces = [
    { line: 1, script: 5 },
    { line: 5, script: 20 }
  ]

  it("is the script's in the error of a run", async () => {
    expect(messages(await run(sql, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/\nLINE 7: select from from\n/)])
    const second = sql.replace('select from from', 'select 3')
    expect(messages(await run(second, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/\nLINE 22: select from from\n/)])
    expect(messages(await run(sql), 'error')).toEqual([expect.stringMatching(/\nLINE 3: select from from\n/)])
  })

  it('is that of its statement where the error names no line', async () => {
    const failing = sql.replace('select from from', "select error('no')")
    expect(messages(await run(failing, 'tab', { pieces }), 'error')).toEqual([expect.stringMatching(/^Statement starting at line 7:\n/)])
  })

  it("is the script's line in what could not be formatted", async () => {
    const { problems } = await session.format(sql, pieces)
    expect(problems.map(({ where }) => where)).toEqual(['Batch starting at line 7: ', 'Batch starting at line 22: '])
    expect(problems[1].text).toContain('\nLINE 22: select from from\n')
    expect(problems[1].place).toEqual({ line: 22, column: 13 })
    expect((await session.format(sql)).problems[0].where).toBe('Batch starting at line 3: ')
  })
})

describe('an error that names no line', () => {
  /** What the one error of a script says first, and where it is. */
  async function whereOf(sql: string, more: Partial<RunRequest> = {}): Promise<{ first: string; place: unknown }> {
    const found = (await run(sql, 'tab', more)).flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event] : []))
    expect(found).toHaveLength(1)
    return { first: found[0].text.split('\n')[0], place: found[0].place }
  }

  it('is said to be of the statement it is of, and can be gone to', async () => {
    await run('create table a(i int primary key)')
    const script = 'insert into a values (1);\ninsert into a values (2);\n\n-- twice\n  insert into a\n  values (1);\nselect 1'
    expect(await whereOf(script)).toEqual({ first: 'Statement starting at line 5:', place: { line: 5, column: 3 } })
    expect(await whereOf('select 1; create table a(i int)')).toEqual({ first: 'Statement starting at line 1:', place: { line: 1, column: 11 } })
  })

  it('is of its statement in a later batch, and in what was selected', async () => {
    await run('create table a(i int)')
    expect(await whereOf('select 1\nGO\nselect 2;\ncreate table a(i int)')).toMatchObject({ place: { line: 4, column: 1 } })
    const pieces = [{ line: 1, script: 10, column: 5 }]
    expect(await whereOf('select 1;\ncreate table a(i int)', { pieces })).toEqual({ first: 'Statement starting at line 11:', place: { line: 11, column: 1 } })
    expect(await whereOf('select 1; create table a(i int)', { pieces })).toMatchObject({ place: { line: 10, column: 15 } })
  })

  it('needs no more said of it when it is of the only statement', async () => {
    await run('create table a(i int)')
    const { first, place } = await whereOf('create table a(i int)')
    expect(first).toMatch(/^Catalog Error/)
    expect(place).toBeUndefined()
  })
})
