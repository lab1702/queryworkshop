// The hints under the errors that habits from SQL Server make, and the table of the guide that has more of them. All of
// it is asked of DuckDB itself: another version may word its errors otherwise, or take what this one does not.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { scanSql } from '../src/shared/tokens'
import { end, errors, inSession } from './helpers/engineSession'

vi.mock('../src/shared/tokens', async (original) => {
  const tokens = await original<typeof import('../src/shared/tokens')>()
  return { ...tokens, scanSql: vi.fn(tokens.scanSql) }
})

let session: EngineSession
const { run } = inSession(() => session)

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  const columns = 'id integer, first_name varchar, last_name varchar, city varchar, ordered date, quantity integer'
  const made = await run(`create table orders(${columns}); create table "Order Details"(id integer); insert into orders values (1, 'A', 'B', 'Oslo', '2026-01-05', 2)`)
  expect(end(made).status).toBe('ok')
})
afterAll(() => session.close())

const failure = async (sql: string): Promise<Extract<RunEvent, { type: 'message' }>> => {
  const found = (await run(sql)).flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event] : []))
  expect(found, sql).toHaveLength(1)
  return found[0]
}
const hintOf = async (sql: string): Promise<string | null> => /^Hint: (.*)$/m.exec((await failure(sql)).text)?.[1] ?? null

describe('an error that a habit from SQL Server makes', () => {
  const limit = (count: string): string => `DuckDB has no TOP: put LIMIT ${count} at the end of the query.`
  const named = (name: string): string => `DuckDB has names in double quotes and not in brackets: "${name}".`
  const listed = (name: string): string => `DuckDB takes [${name}] for a list, which has commas. If it is a name, write it in double quotes: "${name}".`
  const text = (value: string): string => `DuckDB takes "${value}" for the name of a column. If it is text, write it in single quotes: '${value}'.`
  const JOIN = 'DuckDB joins text with || and not with +.'
  it.each([
    ['select top 10 * from orders', limit('10')],
    ['select 1;\n\nselect distinct top 5 city from orders', limit('5')],
    ['select top (3) * from orders', limit('3')],
    ['select top (3) id, city from orders', limit('3')],
    ['select top(3) orders.id from orders', limit('3')],
    ['select top 10 percent * from orders', limit('10%')],
    ['select top (10) percent * from orders', limit('10%')],
    ['select * from [Order Details]', named('Order Details')],
    ['select o.[city] from orders o', named('city')],
    ['select id, [first name] from orders', listed('first name')],
    ['select [is active] from orders', listed('is active')],
    ['create table made([id] int)', named('id')],
    ['select getdate()', 'DuckDB has no GETDATE: use now(), or current_date for the date alone.'],
    ["select isnull(city, 'x') from orders", 'DuckDB has no ISNULL: use coalesce(value, replacement).'],
    ["select isnull(substr(city, 1), 'x') from orders", 'DuckDB has no ISNULL: use coalesce(value, replacement).'],
    ["select first_name + ' ' + last_name from orders", JOIN],
    ['select first_name + last_name from orders', JOIN],
    ["select 'a' + 'b'", JOIN],
    ['declare @OrderId int = 5;\nselect @OrderId', "DuckDB has no DECLARE: write SET VARIABLE OrderId = ..., and getvariable('OrderId') where its value is used."],
    ['begin tran', 'DuckDB has no TRAN: write BEGIN TRANSACTION, or just BEGIN.'],
    ['commit tran', 'DuckDB has no TRAN: write COMMIT TRANSACTION, or just COMMIT.'],
    ['select * from orders where city = "Oslo"', text('Oslo')],
    ['select * from orders where city in (\'x\', "New York")', text('New York')],
    ['select "abc"', text('abc')]
  ])('has a hint: %s', async (sql, hint) => {
    expect(await hintOf(sql)).toBe(hint)
  })

  it.each([
    // Meant otherwise, or not surely meant so.
    'select top from orders',
    'select top 5 with ties * from orders',
    'select id 10 from orders',
    'select isnull(city) from orders',
    'select getdat()',
    'select city + 1 from orders',
    'select * from nosuch',
    'select "no such" from orders',
    'select [x for x in y z] from orders',
    'select [1 2]',
    // Queries and values in a list.
    'select [select id from orders]',
    'select array[select id from orders]',
    'select * from [select id from orders]',
    'select [distinct id] from orders',
    'select [id as x] from orders',
    'select [id desc] from orders',
    "select 'a [b c d'; select d e f",
    'declare @t table (id int)',
    'begin trans',
    'select * from orders limit 1 top 5'
  ])('has none: %s', async (sql) => {
    expect(await hintOf(sql)).toBeNull()
  })

  it('keeps its place, and its LINE where the hint comes after it', async () => {
    const top = await failure('select 1;\nselect top 10 *\nfrom orders')
    expect(top.place).toEqual({ line: 2, column: 12 })
    expect(top.text).toMatch(/\n\nLINE 2: select top 10 \*\n {19}\^\^\n\nHint: [^\n]+$/)
  })

  it('has the hint above a long list of functions', async () => {
    const plus = await failure('select first_name + last_name\nfrom orders')
    expect(plus.place).toEqual({ line: 1, column: 19 })
    expect(plus.text.split('\n')[1]).toBe(`Hint: ${JOIN}`)
    expect(plus.text).toMatch(/\n\tCandidate functions:\n[^]*\nLINE 1: select first_name \+ last_name\n[^\n]*\^$/)
  })

  it('has it for an estimated plan too', async () => {
    const [error] = errors(await run('select top 10 * from orders', 'tab', { plan: 'estimated' }))
    expect(error).toContain(`Hint: ${limit('10')}`)
  })
})

it('is looked for in the statement with the error alone, however long the script', async () => {
  const count = 200
  const script = 'select top 10 * from orders;\n'.repeat(count)
  vi.mocked(scanSql).mockClear()
  const found = errors(await run(script, 'tab', { plan: 'estimated' }))
  expect(found).toHaveLength(count)
  for (const error of found) expect(error).toContain('Hint: DuckDB has no TOP')
  const read = vi.mocked(scanSql).mock.calls.reduce((sum, [sql]) => sum + sql.length, 0)
  expect(read).toBeGreaterThan(0)
  expect(read).toBeLessThan(3 * script.length)
})

describe('the table of the guide for those who come from SQL Server', () => {
  const guide = readFileSync(join(__dirname, '../docs/guide.md'), 'utf8')
  const section = /\n## Coming from SQL Server\r?\n([^]*?)\n## /.exec(guide)![1]
  const rows = [...section.matchAll(/^\| (.+?) \| (.+?) \|\r?$/gm)].filter((row) => row[1] !== 'In SQL Server')
  /** What stands in a cell as code; a | in a table is written with a \ before it. */
  const code = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1].replaceAll('\\|', '|'))

  it('has nothing for DuckDB that it does not run', async () => {
    expect(rows.length).toBeGreaterThan(15)
    const statement = /^(?:SELECT|CREATE|SET|BEGIN|COMMIT|ROLLBACK|DESCRIBE)\b/
    // Words of the text, and no SQL to run by itself.
    const words = new Set(['=', 'LIKE', 'main', 'ROLLBACK'])
    for (const piece of rows.flatMap((row) => code(row[2])).filter((each) => !words.has(each))) {
      const events = await run(statement.test(piece) ? piece : `SELECT ${piece} FROM orders`, 'guide')
      expect(errors(events), piece).toEqual([])
    }
  })

  it('says what is so of comparing and dividing', async () => {
    const value = async (sql: string): Promise<unknown> => (await run(`select ${sql}`)).flatMap((event) => (event.type === 'rows' ? event.rows : []))[0][0]
    expect(await value("['Oslo' = 'oslo', 'Oslo' like 'oslo', 'Oslo' ilike 'oslo']")).toEqual([false, false, true])
    expect(await value('(7 // 2)::varchar || (7 / 2)::varchar')).toBe('33.5')
    expect(await value("instr('Oslo', 's')::int")).toBe(2)
  })
})
