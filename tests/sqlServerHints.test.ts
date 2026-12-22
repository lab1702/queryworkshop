// The hints under the errors that habits from SQL Server make, and the table of the guide that has more of them. All of
// it is asked of DuckDB itself: another version may word its errors otherwise, or take what this one does not.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'
import { scanSql } from '../src/shared/tokens'
import { end, errors, inSession, quoted, rowsOf } from './helpers/engineSession'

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
  const oneValue = (name: string): string => `DuckDB takes [${name}] for a list of one value. If it is a name, write it in double quotes: "${name}".`
  const INTO = 'DuckDB has no SELECT ... INTO: write CREATE TABLE name AS in front of the query and take the INTO out.'
  const INTO_TEMPORARY =
    'DuckDB has no SELECT ... INTO: write CREATE TEMP TABLE name AS in front of the query, with no # in the name, and take the INTO out.'
  const TEMPORARY = 'DuckDB has no # in the name of a temporary table: it is made with CREATE TEMP TABLE, and has a name like any other.'
  const DBO = 'DuckDB has no schema dbo: its own is called main, and can be left out.'
  const HELP = 'DuckDB has no sp_help: use DESCRIBE and the name of the table, without quotes.'
  const GO = 'GO takes no number here: write GO alone, which runs its batch once.'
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
    ['select "abc"', text('abc')],
    ['select convert(varchar, id) from orders', 'DuckDB has no CONVERT: use CAST(value AS type).'],
    ['select CONVERT(varchar(10), id) from orders', 'DuckDB has no CONVERT: use CAST(value AS type).'],
    ["select convert(varchar, ordered, 103) from orders", "DuckDB has no CONVERT: use CAST(value AS type), or strftime(value, '%d/%m/%Y') to write a date in a form of its own."],
    ['select try_convert(int, city) from orders', 'DuckDB has no TRY_CONVERT: use TRY_CAST(value AS type).'],
    ['select try_convert(decimal(9, 2), city) from orders', 'DuckDB has no TRY_CONVERT: use TRY_CAST(value AS type).'],
    ["select iif(quantity > 1, 'a', 'b') from orders", 'DuckDB has no IIF: use if(condition, value, other).'],
    ["select charindex('s', city) from orders", 'DuckDB has no CHARINDEX: use instr(text, search), with what is looked for last.'],
    ["select charindex('s', city, 2) from orders", 'DuckDB has no CHARINDEX: use instr(text, search), with what is looked for last. It always looks from the start of the text.'],
    ['select dateadd(day, 7, ordered) from orders', 'DuckDB has no DATEADD: add an interval, as in date + INTERVAL 7 DAY.'],
    ['select eomonth(ordered) from orders', 'DuckDB has no EOMONTH: use last_day(date).'],
    ["select replicate('a', 3)", 'DuckDB has no REPLICATE: use repeat(text, count).'],
    ['select newid()', 'DuckDB has no NEWID: use uuid().'],
    ['select sysdatetime()', 'DuckDB has no SYSDATETIME: use now(), or current_date for the date alone.'],
    ['select getutcdate()', "DuckDB has no GETUTCDATE: use now() AT TIME ZONE 'UTC'."],
    ['select datename(month, ordered) from orders', 'DuckDB has no DATENAME: use monthname(date).'],
    ['select datename(dw, ordered) from orders', 'DuckDB has no DATENAME: use dayname(date).'],
    ['select datediff(day, ordered, current_date) from orders', "DuckDB has the part of a date in quotes: datediff('day', ...)."],
    ["select datediff(m, '2026-01-01', '2026-03-01')", "DuckDB has the part of a date in quotes: datediff('month', ...)."],
    ['select datepart(dw, ordered) from orders', "DuckDB has the part of a date in quotes: datepart('weekday', ...). It counts the days from 0, for Sunday."],
    ['select * into copied from orders', INTO],
    ['select id, city\ninto main.copied\nfrom orders\nwhere id = 1', INTO],
    ['with q as (select 1 a) select * into z from q', INTO],
    ['select 1 as a into z', INTO],
    ['select * into #recent from orders', INTO_TEMPORARY],
    ['select * into ##recent from orders', INTO_TEMPORARY],
    ['create table #t(i int)', TEMPORARY],
    ['select * from #t', TEMPORARY],
    ['select * from orders o join #t on true', TEMPORARY],
    ['drop table if exists #t', TEMPORARY],
    ['select * from dbo.orders', DBO],
    ['select * from DBO.orders', DBO],
    // DuckDB names no line for these.
    ['insert into dbo.orders (id) values (1)', DBO],
    ['create table dbo.made(i int)', DBO],
    ['select * from orders o cross apply (select id + 1 n) x', 'DuckDB has no CROSS APPLY: write CROSS JOIN LATERAL in its place.'],
    ['select * from orders o outer apply (select id + 1 n) x', 'DuckDB has no OUTER APPLY: write LEFT JOIN LATERAL in its place, and ON true after the name it is given.'],
    ["sp_help 'orders'", HELP],
    ["exec sp_help 'orders'", HELP],
    ['execute sp_help orders', HELP],
    ['sp_help', 'DuckDB has no sp_help: SHOW TABLES lists the tables.'],
    ['exec add_order 5', 'DuckDB has no stored procedures. A query with parameters can be kept as a macro: CREATE MACRO name(a, b) AS TABLE SELECT ...'],
    ["select * from orders where [city] = 'Oslo'", oneValue('city')],
    ['select * from orders where id = 1 and [Quantity] > 1', oneValue('Quantity')],
    ["select * from orders where 'Oslo' = [city]", oneValue('city')],
    ["select * from orders where [city] in ('Oslo')", oneValue('city')],
    ["select * from orders where [city] not like 'O%'", oneValue('city')],
    ['select * from orders where [id] = 1', oneValue('id')],
    ['select * from orders\ngo 5', GO],
    ['select * from orders;\n  GO 5 -- times', GO],
    ['select 1 where true\ngo 5\nselect 2', GO]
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
    'select * from orders limit 1 top 5',
    // Another function, or one of another schema, or not called as SQL Server has it.
    'select "iif"(1, 2, 3)',
    'select x.iif(1, 2, 3)',
    'select iif(1)',
    'select converted(varchar, id) from orders',
    'select converts(varchar(10), id) from orders',
    'select datediff(days_ago, ordered, ordered) from orders',
    'select datediff(ordered, day, ordered) from orders',
    'select day from orders',
    "select 'datediff(' || day from orders",
    'select datename(year, ordered) from orders',
    // An INTO, a # or a name that is not in such a place.
    'select into copied from orders',
    'select * from orders into copied',
    'select id from orders where into = 1',
    'insert into orders select * into z from orders',
    'select (select 1 into x)',
    'select * into @x from orders',
    'select id # 2 from orders',
    'select * from # t',
    "select 'dbo.orders' from dbo_orders",
    'select * from dbo2.orders',
    'select apply from (select 1) cross',
    'select * from orders cross applied (select 1)',
    'select sp_help from orders',
    "exec ('select 1')",
    "exec sp_rename 'a', 'b'",
    "select * from (select [1, 2] a) where a = 'x'",
    "select * from (select ['x'] city) where city = 'x'",
    'select * from orders where [1] = 1 and [id, id] = 2',
    'select id from orders oops 5',
    'select id go 5 from orders'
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

describe('a semicolon that is missing between two statements', () => {
  const missing = (word: string): string =>
    `DuckDB needs a semicolon between statements: if ${word} begins a new one here, put ; at the end of the one before it.`
  it.each([
    ["insert into orders (id, city) values (5, 'a')\nselect * from orders", 'SELECT'],
    ['select * from orders\nselect * from orders', 'SELECT'],
    ['select * from orders -- the first\r\n\r\n  SELECT 1', 'SELECT'],
    ['update orders set id = 5\nselect * from orders', 'SELECT'],
    ['begin\nselect 1', 'SELECT'],
    ['drop table orders\ndrop table x', 'DROP'],
    ['create table made(i int)\ninsert into made values (1)', 'INSERT'],
    ['create table made as\nselect 1\nselect * from made', 'SELECT'],
    ['use memory\nselect 1', 'SELECT'],
    ['select 1;\nselect 2\nselect 3', 'SELECT'],
    ["select 'a; b'\nselect 2", 'SELECT'],
    ['select 1\nunion\nselect 2\nselect 3', 'SELECT'],
    ['with q as (select 1)\nselect * from q\nwith r as (select 2) select * from r', 'WITH'],
    ['select * from orders where id = 1\nupdate orders set id = 2', 'UPDATE'],
    ['select * from orders where id = 1\nbegin transaction\ndelete from orders', 'BEGIN'],
    ['insert into orders (id) values (1)\ncommit', 'COMMIT'],
    // Taken for an alias, so that DuckDB stops a word later.
    ['select * from orders\ndelete from orders', 'DELETE'],
    ['select * from orders\nupdate main.orders set id = 1', 'UPDATE'],
    ['select * from orders\ninsert into orders (id) values (1)', 'INSERT'],
    ['select * from orders\ndrop table orders', 'DROP'],
    ['select * from orders\nuse memory', 'USE']
  ])('is told of: %s', async (sql, word) => {
    expect(await hintOf(sql)).toBe(missing(word))
    // It is what was wrong: with it, what is left of the script is another matter, if anything is.
    const text = (await failure(sql)).text
    expect(text).toMatch(/^Parser Error: syntax error/)
  })

  it.each([
    'select id select from orders',
    'select id,\nselect from orders',
    'select id from orders where id in (1, 2\nselect 2)',
    'select id from orders where id =\nselect 2',
    'select 1 +\nselect 2',
    'select * from orders\njoin\nselect 2',
    'select * from orders order by\nselect 2',
    'select case when true then 2\nselect 2',
    'select * from orders where exists\nselect 2',
    'create table made\nselect 1',
    'update orders\nselect 1',
    'insert into orders values (1,\nselect 2',
    'with q as (select 1)\nwith r as (select 2) select * from q',
    'select * from orders\nwith (nolock)',
    'select * from orders\nupdate\nfrom orders',
    'select * from orders\nuse index (x)',
    'create view made as select 1\nwith check option',
    'from orders where id = 1\nselect id',
    'select * from orders\ndrop the lot',
    'select * from orders\n"select" 2',
    'select 1;\nselect * from orders where\nselect 2',
    '/* select 1\n*/ select 2 2\nselect 3',
    '\nselect from orders'
  ])('is not told of where it is not surely what is wrong: %s', async (sql) => {
    expect((await hintOf(sql)) ?? '').not.toContain('semicolon')
  })

  it.each([
    'with q as (select 1 as id)\ninsert into orders (id) select id from q',
    'create or replace temp table made as\nselect 1',
    'explain\nselect 1',
    'select 1\nunion all\nselect 2',
    'insert into orders (id)\nselect 9'
  ])('is needed nowhere in one statement of several lines: %s', async (sql) => {
    expect(end(await run(sql)).status).toBe('ok')
  })

  it('is told of in a selection, in an estimated plan, by Format SQL and inside a transaction', async () => {
    const sql = 'select 1\nselect 2'
    const pieces = [{ line: 1, script: 5 }]
    expect(errors(await run(sql, 'tab', { pieces }))[0]).toMatch(/^Parser Error[^]*\n\nLINE 6: select 2\n[^]*\n\nHint: DuckDB needs a semicolon/)
    expect(errors(await run(sql, 'tab', { plan: 'estimated' }))[0]).toContain(missing('SELECT'))
    expect((await session.format(sql)).problems[0].text).toContain(missing('SELECT'))
    await run('begin', 'open')
    expect(errors(await run(sql, 'open'))[0]).toContain(missing('SELECT'))
    await run('rollback', 'open')
  })
})

it('writes in a hint only what DuckDB runs', async () => {
  const date = "date '2026-01-05'"
  const pieces = [
    ...[`strftime(${date}, '%d/%m/%Y')`, "CAST('1' AS int)", "TRY_CAST('x' AS int)", 'if(true, 1, 2)', "instr('Oslo', 's')", `${date} + INTERVAL 7 DAY`],
    ...[`last_day(${date})`, "repeat('a', 3)", 'uuid()', 'now()', "now() AT TIME ZONE 'UTC'", `monthname(${date})`, `dayname(${date})`]
  ].map((value) => `SELECT ${value}`)
  const parts = ['year', 'quarter', 'month', 'dayofyear', 'day', 'week', 'weekday', 'hour', 'minute', 'second', 'millisecond', 'microsecond']
  pieces.push(...parts.map((part) => `SELECT datediff('${part}', now(), now()), datepart('${part}', now())`))
  pieces.push('SELECT * FROM orders o CROSS JOIN LATERAL (SELECT o.id + 1 AS n) x', 'SELECT * FROM orders o LEFT JOIN LATERAL (SELECT o.id + 1 AS n) x ON true')
  pieces.push('SHOW TABLES', 'CREATE MACRO kept(a, b) AS TABLE SELECT a, b', 'CREATE TEMP TABLE recent AS WITH q AS (SELECT 1 AS i) SELECT * FROM q')
  for (const sql of pieces) expect(errors(await run(sql, 'pieces')), sql).toEqual([])
  expect(rowsOf(await run("SELECT datepart('weekday', date '2026-01-04')::int", 'pieces'))).toEqual([[0]])
})

describe('a CSV file that is not in UTF-8', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'queryworkshop-encoding-'))
    writeFileSync(join(dir, 'people.csv'), Buffer.from('id,name\n1,Jos\u00e9\n2,Bo\n', 'latin1'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  it('says first how to read one from Windows, above what DuckDB has to say, also where it names no line', async () => {
    const path = quoted(join(dir, 'people.csv'))
    for (const from of [`read_csv(${path})`, path]) {
      const { text } = await failure(`select * from ${from}`)
      expect(text).toMatch(
        /^Invalid Input Error: [^]* not utf-8 encoded\.\nHint: if the file comes from Excel or another Windows program, give its encoding: read_csv\('\.\.\.', encoding = 'latin-1'\)\.\n\nPossible Solution: /
      )
    }
    expect(rowsOf(await run(`select name from read_csv(${path}, encoding = 'latin-1')`))).toEqual([['Jos\u00e9'], ['Bo']])
  })

  it('is said to need the encoding of Windows where latin-1, which the hint before says to try, does not do', async () => {
    // A euro sign, as Windows writes it.
    writeFileSync(join(dir, 'prices.csv'), Buffer.concat([Buffer.from('id,price\n1,'), Buffer.from([0x80]), Buffer.from('5\n')]))
    const path = quoted(join(dir, 'prices.csv'))
    expect((await failure(`select * from ${path}`)).text).toContain("encoding = 'latin-1'")
    // Not run with windows-1252 here, which would have DuckDB download an extension.
    expect((await failure(`select * from read_csv(${path}, encoding = 'latin-1')`)).text).toMatch(
      /^Invalid Input Error: File is not latin-1 encoded\n[^]*Hint: the file has characters that latin-1 has not, such as \u20ac or curly quotes: read_csv\('\.\.\.', encoding = 'windows-1252'\)\. DuckDB downloads an extension for that encoding the first time\.$/
    )
  })

  it('is told from one in UTF-16, which latin-1 would make nonsense of', async () => {
    const wide = Buffer.from('id,name\n1,Jos\u00e9\n2,Bo\n', 'utf16le')
    const files = { marked: Buffer.concat([Buffer.from([0xff, 0xfe]), wide]), unmarked: wide }
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, `${name}.csv`), content)
      const path = quoted(join(dir, `${name}.csv`))
      expect((await failure(`select * from ${path}`)).text, name).toContain("\nHint: this file is in UTF-16: give its encoding, as in read_csv('...', encoding = 'utf-16').\n\nPossible Solution: ")
      expect(rowsOf(await run(`select name from read_csv(${path}, encoding = 'utf-16')`)), name).toEqual([['Jos\u00e9'], ['Bo']])
    }
    // DuckDB does not read the one with the high byte first, though it advises to give it that encoding too.
    writeFileSync(join(dir, 'high.csv'), Buffer.from(files.marked).swap16())
    expect((await failure(`select * from ${quoted(join(dir, 'high.csv'))}`)).text).toContain('\nHint: this file is in UTF-16 with the high byte first, which DuckDB does not read')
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
    const words = new Set(['=', 'LIKE', 'main', 'ROLLBACK', 'GO', 'EXEC'])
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
