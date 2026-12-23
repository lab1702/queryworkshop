// The hints under the errors that habits from SQL Server make, and the table of the guide that has more of them. All of
// it is asked of DuckDB itself: another version may word its errors otherwise, or take what this one does not.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { isRelativePath } from '../src/engine/sqlServerHints'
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
  const columns = 'id integer, first_name varchar, last_name varchar, city varchar, ordered date, quantity integer, customer integer'
  const made = await run(`create table orders(${columns}); create table "Order Details"(id integer); create table customers(id integer, city varchar); insert into orders values (1, 'A', 'B', 'Oslo', '2026-01-05', 2, 1)`)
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
  const joined = (count: string, word: string): string =>
    `DuckDB has no TOP: put LIMIT ${count} at the end of this SELECT, and brackets around the two, as in (SELECT ... LIMIT ${count}). At the end of the query it would count for all of the ${word}.`
  const inBrackets = (count: string): string => `DuckDB has no TOP: put LIMIT ${count} at the end of this SELECT, before the bracket that closes it.`
  const variable = (name: string, set = name): string =>
    `DuckDB has no variables written @${name}: SET VARIABLE ${set} = ... gives one its value, and getvariable('${name}') reads it.`
  const leftOut = (what: string): string => `DuckDB has no ${what}, and needs none: leave it out.`
  const NOLOCK = `${leftOut('WITH (NOLOCK)')} Reading never waits for a change that is under way.`
  const IDENTITY = "DuckDB has no IDENTITY: run CREATE SEQUENCE ids first, and write DEFAULT nextval('ids') where IDENTITY stands."
  const max = (type: string): string => `DuckDB has no (max): leave it out, as ${type} alone has no limit to its length.`
  const type = (name: string, held: string): string => `DuckDB has no type ${name}: use ${held}.`
  const PROCEDURES = 'DuckDB has no stored procedures. A query with parameters can be kept as a macro: CREATE MACRO name(a, b) AS TABLE SELECT ...'
  const IF = 'DuckDB has no IF for statements: a script runs all of them, one after the other. DROP TABLE IF EXISTS and CREATE TABLE IF NOT EXISTS do without it.'
  const target = (verb: string, write: string): string => `DuckDB has the table to ${verb} by its own name, and not in FROM: write ${write}`
  const ALONE = 'UPDATE orders AS o SET ... WHERE ..., without the FROM.'
  const OTHERS = 'UPDATE orders AS o SET ... FROM ... WHERE ..., with only the other tables in FROM, and what joins them to o in WHERE.'
  const USING = 'DELETE FROM orders AS o USING ... WHERE ..., with only the other tables in USING, and what joins them to o in WHERE.'
  const returning = (list: string): string => `DuckDB has no OUTPUT: end the statement with RETURNING and the columns, without ${list}. before their names.`
  const SPLIT = "(SELECT unnest(string_split(text, ',')) AS value)"
  const STYLED = "DuckDB has no CONVERT: use CAST(value AS type), or strftime(value, '%d/%m/%Y') to write a date in a form of its own."
  const NO_SET_ALIAS = 'in SET, write the name of the column alone, without its table or an alias before it: SET city = ..., and not SET o.city = ...'
  it.each([
    ['select top 1 id from orders union all select id from orders', joined('1', 'UNION')],
    ['select id from orders except select top (2) id from orders', joined('2', 'EXCEPT')],
    ['select * from (select top 1 id from orders) x', inBrackets('1')],
    ['with q as (select top 5 id from orders where id in (1, 2)) select * from q union select 1', inBrackets('5')],
    ['select * from (select top 1 id from orders union select 2) x', joined('1', 'UNION')],
    ['select top 3 id from (select 1 id union select 2) x', limit('3')],
    ['select convert(varchar(10), ordered, 103) from orders', STYLED],
    ['select convert(char(8), getdate(), 112), id from orders', STYLED],
    ['select convert(decimal(9, 2), city), id, 2 from orders', 'DuckDB has no CONVERT: use CAST(value AS type).'],
    // Variables.
    ['select * from orders where id = @x', variable('x')],
    ['select @x', variable('x')],
    ['select @n = count(*) from orders', variable('n')],
    ['select @City = city from orders', variable('City')],
    ['select * from orders where ordered = @ordered', variable('ordered')],
    ['select * from orders where id =@id', variable('id')],
    ['select * from orders where id<@id', variable('id')],
    ['select * from orders where ordered >= @from', variable('from', '"from"')],
    ['select * from orders limit @n', variable('n')],
    ['insert into orders (id) values (@id)', variable('id')],
    ['set @n = 5', variable('n')],
    ['select 1;\nset @n += 1', variable('n')],
    // Names given in FROM.
    ['update o set quantity = 99 from orders o where o.id = 1', target('update', ALONE)],
    ['UPDATE o SET quantity = 99 FROM Orders AS o', target('update', ALONE.replace('orders', 'Orders'))],
    ['update o set quantity = 1 from "Order Details" d join orders o on d.id = o.id', target('update', OTHERS)],
    ['update o set quantity = 1 from main.orders o, customers c where c.id = o.id', target('update', OTHERS.replace('orders', 'main.orders'))],
    ['with q as (select 1 as i) update o set quantity = 1 from orders o join q on q.i = o.id', target('update', OTHERS)],
    ['update orders set quantity = 9 from orders where orders.id = 1', target('update', 'UPDATE orders SET ... WHERE ..., without the FROM.')],
    ['delete o from orders o where o.id = 99', target('delete', 'DELETE FROM orders AS o WHERE ...')],
    ['delete from o from orders o where o.id = 99', target('delete', 'DELETE FROM orders AS o WHERE ...')],
    ['delete orders from orders o join customers c on c.id = o.id', target('delete', USING)],
    ['update orders set orders.quantity = 1', NO_SET_ALIAS],
    // Statements, and parts of them.
    ['set nocount on;\nselect 1', leftOut('SET NOCOUNT')],
    ['set quoted_identifier off', leftOut('SET QUOTED_IDENTIFIER')],
    ['set ansi_nulls, ansi_padding on', leftOut('SET ANSI_NULLS')],
    ['set identity_insert orders on', leftOut('SET IDENTITY_INSERT')],
    ['set transaction isolation level read uncommitted', 'DuckDB has no isolation levels: leave this out. A transaction sees the data as it was when it began, whatever others change meanwhile.'],
    ['select * from orders with (nolock)', NOLOCK],
    ['select * from orders o join customers c with(nolock) on true', NOLOCK],
    ['select * from orders (nolock)', NOLOCK.replace('WITH ', '')],
    ['update orders with (updlock, rowlock) set id = 1', leftOut('WITH (UPDLOCK, ROWLOCK)')],
    ['insert into orders with (tablock) select * from orders', leftOut('WITH (TABLOCK)')],
    ['create table made(id int identity(1,1), n int)', IDENTITY],
    ['create table made(id int not null identity primary key)', IDENTITY],
    ['alter table orders add n int identity', IDENTITY],
    ['create table made(n nvarchar(max))', max('NVARCHAR')],
    ['select cast(city as varchar ( max )) from orders', max('VARCHAR')],
    ['create table made(n varbinary(50))', 'DuckDB has no length for varbinary: leave it out.'],
    ['create table made(d datetime2(7))', type('datetime2', 'TIMESTAMP')],
    ['create table made(d datetimeoffset)', type('datetimeoffset', 'TIMESTAMPTZ')],
    ['select cast(id as Money) from orders', type('money', 'DECIMAL(19, 4)')],
    ['create table made(g uniqueidentifier)', type('uniqueidentifier', 'UUID')],
    ['if exists (select 1 from orders) select 1', IF],
    ["if object_id('x') is not null drop table x", IF],
    ['while 1 = 1 select 1', 'DuckDB has no WHILE: a script runs each of its statements once.'],
    ["print 'x'", 'DuckDB has no PRINT: write SELECT in its place, which shows the value in Results.'],
    ['begin try select 1 end try', 'DuckDB has no TRY and CATCH: a script stops at its first error.'],
    ["bulk insert orders from 'x.csv'", "DuckDB has no BULK INSERT: write COPY name FROM 'file.csv', or INSERT INTO name SELECT * FROM read_csv('file.csv')."],
    ['insert Orders values (1)', 'DuckDB needs INTO after INSERT: INSERT INTO Orders ...'],
    ['insert main.orders (id) select 1', 'DuckDB needs INTO after INSERT: INSERT INTO main.orders ...'],
    ['insert "values" values (1)', 'DuckDB needs INTO after INSERT: INSERT INTO "values" ...'],
    ['delete orders where id = 1', 'DuckDB needs FROM after DELETE: DELETE FROM orders WHERE ...'],
    ['delete orders', 'DuckDB needs FROM after DELETE: DELETE FROM orders'],
    ['insert into orders (id) output inserted.id values (9)', returning('inserted')],
    ['delete from orders output deleted.* where id = 1', returning('deleted')],
    ['update orders set id = 1 output inserted.id, deleted.id', `${returning('inserted')} Those of an UPDATE have the values they were given, and not those before.`],
    ['create or alter view made as select 1 as a', 'DuckDB has no CREATE OR ALTER: write CREATE OR REPLACE VIEW.'],
    ['create or alter proc made as select 1', PROCEDURES],
    ['create procedure made @a int as select @a', PROCEDURES],
    ['create function made(@a int) returns int as begin return @a end', 'DuckDB keeps an expression as a macro, with no @ or types for what it is given: CREATE MACRO name(a, b) AS a + b.'],
    ['create nonclustered index made on orders(city)', 'DuckDB has no NONCLUSTERED: leave it out, as it has one kind of index.'],
    ['create table made(id int, constraint k primary key clustered (id))', 'DuckDB has no CLUSTERED: leave it out, as it has one kind of index.'],
    ['create index made on orders(city) include (id)', 'DuckDB has no INCLUDE for an index: leave it out.'],
    ['alter table orders alter column City varchar(10); select 1', 'DuckDB has TYPE before the new type: ALTER COLUMN City TYPE varchar(10).'],
    ['alter table orders alter column id bigint not null', 'DuckDB has TYPE before the new type: ALTER COLUMN id TYPE bigint. NOT NULL is another ALTER TABLE, with ALTER COLUMN id SET NOT NULL.'],
    ["select string_agg(city, ',') within group (order by city) from orders", "DuckDB has the order of string_agg in its brackets, with no WITHIN GROUP: string_agg(text, ',' ORDER BY text)."],
    ['select * from orders for json path', 'DuckDB has no FOR JSON: SELECT to_json(q) FROM (SELECT ...) q gives each row as JSON, and json_group_array(to_json(q)) all of them together.'],
    ["select city from orders for xml path('')", "DuckDB has no FOR XML. To join the texts of several rows, use string_agg(text, ',')."],
    ['select * from sys.tables', 'DuckDB has no schema sys: use information_schema.tables, or SHOW ALL TABLES.'],
    ['select * from memory.sys.columns', 'DuckDB has no schema sys: use information_schema.columns.'],
    ['select @@rowcount', 'DuckDB has no @@ROWCOUNT: Messages has how many rows each statement changed or gave.'],
    ["select * from orders o cross apply string_split(o.city, 's') s", `DuckDB has no CROSS APPLY, and its string_split gives a list: write CROSS JOIN LATERAL ${SPLIT} s in its place.`],
    ["select * from orders o outer apply string_split(o.city, 's') s", `DuckDB has no OUTER APPLY, and its string_split gives a list: write LEFT JOIN LATERAL ${SPLIT} s ON true in its place.`],
    ["select value from string_split('a,b', ',')", `in DuckDB string_split gives a list: write ${SPLIT} in its place, for a row for each part.`],
    // Functions.
    ["select stuff(city, 1, 1, 'x') from orders", 'DuckDB has no STUFF: use left(text, start - 1) || new || substr(text, start + length).'],
    ['select datefromparts(2026, 1, 2)', 'DuckDB has no DATEFROMPARTS: use make_date(year, month, day).'],
    ['select isnumeric(city) from orders', 'DuckDB has no ISNUMERIC: use TRY_CAST(text AS DOUBLE) IS NOT NULL.'],
    ["select choose(1, 'a', 'b')", 'DuckDB has no CHOOSE: use a list and a number from 1 on: [first, second][index].'],
    ["select format(ordered, 'yyyy-MM-dd') from orders", "DuckDB's format is for numbers and text: use strftime(value, '%d/%m/%Y') to write a date in a form of its own."],
    ["select format(1234.5, 'N2')", "DuckDB's format has another way to say the form, and has it first: format('{:,.2f}', value)."],
    ["select format(id, 'N0') from orders", "DuckDB's format has another way to say the form, and has it first: format('{:,}', value)."],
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
    // No table is named, and no word that begins what comes after one is.
    'insert values (1)',
    'insert select (1)',
    'insert default values',
    'delete where id = 1',
    'delete where',
    'delete returning',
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
    'select id go 5 from orders',
    // An @ that is no variable, or a name that is none of the FROM.
    'select @(x) from orders',
    'select @x.id from orders',
    'select @nosuch(1)',
    "select 'a' @ 'b'",
    'select @- 5',
    'update o set quantity = 1',
    'update o set quantity = 1 from (select * from orders) o',
    'update nosuch set quantity = 1 from orders o where o.id = 1',
    'delete from nosuch where id = 1',
    // Words that are names, or stand elsewhere.
    'set nosuch = on',
    'set threads on',
    'select * from orders with (index(x))',
    'select * from orders with (x)',
    'select * from nosuch(nolocks)',
    'create table made(id identity)',
    'create table made(id int, identity)',
    'select id identity 5 from orders',
    'create table made(n varchar(size))',
    'create table made(n moneys)',
    'select if 1',
    'select id print 5 from orders',
    'insert top (5) into orders values (1)',
    'delete top (5) from orders',
    'insert nosuch',
    'select id output inserted.id from orders',
    'create or alter table made(i int)',
    'create table clustered (id int 5)',
    'alter table orders alter column city drop',
    'alter table orders alter city varchar 5',
    'select * from orders for update',
    'select * from sys.nosuch',
    'select * from sys2.tables',
    'select @@nosuch',
    "select format(city, id, 'x') from (select [1] city, 1 id)",
    'select datefromparts(2026, 1)',
    'select square(1, 2)'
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
    ['select * from orders\nuse memory', 'USE'],
    ['drop table if exists nosuch\nset variable x = 1', 'SET'],
    ['select * from orders\nset variable x = 1', 'SET'],
    ['select * from orders\nset threads = 2', 'SET'],
    ['select * from orders\nset nocount on', 'SET'],
    ['select * from orders\nset @x = 1', 'SET'],
    ['select * from orders\nshow tables', 'SHOW'],
    ['select * from orders\nshow all tables', 'SHOW'],
    ['select * from orders\ndescribe main.orders', 'DESCRIBE'],
    ['select * from orders\nsummarize select 1', 'SUMMARIZE'],
    ['select * from orders\nexplain select 1', 'EXPLAIN'],
    ["select * from orders\ncopy orders to 'x.csv'", 'COPY'],
    ["select * from orders\nattach 'x.db'", 'ATTACH'],
    ['select * from orders\ndetach x', 'DETACH'],
    ['select * from orders\npragma version', 'PRAGMA'],
    ['select * from orders\ncall pragma_version()', 'CALL'],
    ['select * from orders\ndeclare @x int = 5', 'DECLARE'],
    ['select * from orders\nexec add_order 5', 'EXEC'],
    ['insert into orders (id) values (1)\nif exists (select 1) select 1', 'IF'],
    ["select * from orders\nprint 'x'", 'PRINT']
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
    'update orders o x\nset id = 5',
    'select * from orders\nset on fire',
    'select * from orders\nshow me more',
    'select * from orders\ncopy that',
    'select * from orders\nif (1)',
    'select * from orders\nprint, 5',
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
  pieces.push('SET VARIABLE x = 1', 'SET VARIABLE x = (SELECT count(*) FROM orders)', 'SET VARIABLE "from" = 1', "SELECT * FROM orders WHERE id = getvariable('x') LIMIT getvariable('from')")
  pieces.push("SELECT left('abc', 2 - 1) || 'x' || substr('abc', 2 + 1)", 'SELECT make_date(2026, 1, 2)', "SELECT instr('Oslo', 's'), regexp_matches('Oslo', 's.o')", "SELECT strlen('a')")
  pieces.push("SELECT TRY_CAST('x' AS DOUBLE) IS NOT NULL, TRY_CAST('x' AS TIMESTAMP) IS NOT NULL", "SELECT ['a', 'b'][1], CAST(1 AS VARCHAR), pow(3, 2), repeat(' ', 3), random(), atan2(1, 2)")
  pieces.push('SELECT current_database(), uuidv7(), version()', `SELECT json_extract('{"a": [1]}', '$.a')`, "SELECT format('{:,.2f}', 1234.5), format('{:,}', 5)", "SELECT strftime(now(), '%d/%m/%Y')")
  pieces.push('UPDATE orders AS o SET city = o.city WHERE o.id = 5', 'UPDATE orders AS o SET city = c.city FROM customers c WHERE c.id = o.customer AND o.id = 5')
  pieces.push('DELETE FROM orders AS o WHERE o.id = 5', 'DELETE FROM orders AS o USING customers c WHERE c.id = o.customer AND o.id = 5', 'DELETE FROM orders WHERE id = 5')
  pieces.push('INSERT INTO orders (id) VALUES (5) RETURNING id', 'UPDATE orders SET city = city WHERE id = 5 RETURNING id', 'DELETE FROM orders WHERE id = 5 RETURNING *')
  pieces.push("CREATE SEQUENCE ids; CREATE TABLE numbered(id integer DEFAULT nextval('ids'), n integer)", 'CREATE OR REPLACE VIEW seen AS SELECT 1 AS a', 'CREATE INDEX by_n ON numbered(n)', 'DROP TABLE numbered; DROP SEQUENCE ids')
  pieces.push('CREATE TABLE typed(a VARCHAR, b NVARCHAR, c VARBINARY, d BINARY, e TIMESTAMP, f TIMESTAMPTZ, g DECIMAL(19, 4), h DECIMAL(10, 4), i UUID, j BLOB)')
  pieces.push('ALTER TABLE typed ALTER COLUMN a TYPE varchar(10)', 'ALTER TABLE typed ALTER COLUMN a SET NOT NULL', 'CREATE MACRO added(a, b) AS a + b')
  pieces.push('DROP TABLE IF EXISTS nosuch', 'CREATE TABLE IF NOT EXISTS orders(i int)', "SELECT string_agg(city, ',' ORDER BY city) FROM orders", "SELECT string_agg(city, ',') FROM orders")
  pieces.push('SELECT to_json(q) FROM (SELECT * FROM orders) q', 'SELECT json_group_array(to_json(q)) FROM (SELECT * FROM orders) q', 'SHOW ALL TABLES')
  const lists = ['information_schema.tables', 'information_schema.columns', 'information_schema.schemata', 'duckdb_databases()', 'duckdb_indexes()', 'duckdb_sequences()']
  pieces.push(...lists.map((list) => `SELECT * FROM ${list}`))
  const split = "(SELECT unnest(string_split(o.city, 's')) AS value)"
  pieces.push(`SELECT s.value FROM orders o CROSS JOIN LATERAL ${split} s`, `SELECT s.value FROM orders o LEFT JOIN LATERAL ${split} s ON true`, "SELECT value FROM (SELECT unnest(string_split('a,b', ',')) AS value)")
  for (const sql of pieces) expect(errors(await run(sql, 'pieces')), sql).toEqual([])
  expect(rowsOf(await run('(SELECT id FROM (VALUES (1), (2)) a(id) LIMIT 1) UNION ALL SELECT id FROM (VALUES (1), (2)) b(id)', 'pieces'))).toHaveLength(3)
  expect(rowsOf(await run("SELECT datepart('weekday', date '2026-01-04')::int", 'pieces'))).toEqual([[0]])
})

describe('a file that is not found', () => {
  const from = process.cwd()
  const looked = (path: string): string => `DuckDB looked for ${resolve(path)}. A path that is not whole starts from ${from}, and not from the folder of the script.`
  it('is said to have been looked for from the folder DuckDB is in, where its path is not whole', async () => {
    expect(await hintOf("select * from 'nosuch/sales.csv'")).toBe(looked('nosuch/sales.csv'))
    expect(await hintOf("select * from read_parquet('nosuch/*.parquet')")).toBe(looked('nosuch/*.parquet'))
    expect(await hintOf("copy orders from 'nosuch.csv'")).toBe(looked('nosuch.csv'))
  })

  it('has no such hint where the path is whole, or in the home folder', async () => {
    expect(await hintOf(`select * from ${quoted(join(tmpdir(), 'nosuch-queryworkshop', 'a.csv'))}`)).toBeNull()
    expect(await hintOf("select * from '~/nosuch-queryworkshop/a.csv'")).toBeNull()
    expect(['s3://a/b.csv', 'https://a.b/c.csv', 'file:/a.csv', '~/a.csv', join(tmpdir(), 'a')].filter(isRelativePath)).toEqual([])
    expect(['a.csv', './a.csv', '../a/b.csv', 'data/a.csv'].filter(isRelativePath)).toHaveLength(4)
  })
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
    const statement = /^(?:SELECT|CREATE|SET|BEGIN|COMMIT|ROLLBACK|DESCRIBE|UPDATE \w+ AS|DELETE FROM|INSERT INTO|ALTER|COPY|SHOW|DROP)\b/
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-guide-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    const file = join(dir, 'orders.csv')
    writeFileSync(file, 'id,first_name,last_name,city,ordered,quantity,customer\n9,A,B,Oslo,2026-01-05,2,1\n')
    // Words of the text, and no SQL to run by itself.
    const words = new Set(['=', 'LIKE', 'main', 'ROLLBACK', 'GO', 'EXEC', 'FROM', 'UPDATE', 'DELETE', 'IF'])
    for (const piece of rows.flatMap((row) => code(row[2])).filter((each) => !words.has(each))) {
      const sql = piece.replace("'orders.csv'", quoted(file))
      const events = await run(statement.test(piece) ? sql : `SELECT ${piece} FROM orders`, 'guide')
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
