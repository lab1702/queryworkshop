// COPY FROM DATABASE where DuckDB would fail for good on it, and lose all that is in memory.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { copiedDatabase } from '../src/engine/databaseCopies'
import { EngineSession } from '../src/engine/session'
import { memoryCopyScript } from '../src/renderer/src/memoryCopy'
import { end, errors, inSession, rowsOf } from './helpers/engineSession'

let session: EngineSession
const { run, value } = inSession(() => session)
beforeEach(async () => void (session = await EngineSession.open(':memory:')))
afterEach(() => session.close())

it('knows the statement by its first words, and the database by its name as SQL has it', () => {
  expect(copiedDatabase('COPY FROM DATABASE memory TO file')).toEqual({ from: 'memory', to: 'file', rows: true })
  expect(copiedDatabase(' copy  from\ndatabase "my ""db" to file (SCHEMA)')).toEqual({ from: 'my "db', to: 'file', rows: false })
  expect(copiedDatabase('-- to b\n/* a /* b */ */ COPY -- c\nFROM /* d */ DATABASE `my ``db` TO "to"')).toEqual({ from: 'my `db', to: 'to', rows: true })
  expect(copiedDatabase("PRAGMA copy_database('it''s', file)")).toEqual({ from: "it's", to: 'file', rows: true })
  expect(copiedDatabase('COPY t FROM \'database.csv\'')).toBeUndefined()
  expect(copiedDatabase(undefined)).toBeUndefined()
})

it.each(['', ' (schema)'])('is refused where a type is made of one that comes after it%s, and nothing is lost', async (options) => {
  await run("create table t(a int); insert into t values (1); create type mood as enum('ok'); create type all_moods as mood[]; attach ':memory:' as file")
  const events = await run(`copy from database memory to file${options}`)
  expect(end(events).status).toBe('error')
  expect(errors(events)[0]).toContain('DuckDB cannot copy the type all_moods, which is made of the type mood')
  expect(await value('select count(*) from memory.main.t')).toBe('1')
  // What it says to do does it.
  const again = /CREATE OR REPLACE TYPE .*;/.exec(errors(events)[0])![0]
  expect(errors(await run(again))).toEqual([])
  expect(errors(await run(`copy from database memory to file${options}`))).toEqual([])
})

it('goes ahead where the types come in an order that works', async () => {
  await run("create type a_mood as enum('ok'); create type moods as a_mood[]; create table t(l moods); attach ':memory:' as file")
  expect(errors(await run('copy from database memory to file'))).toEqual([])
  expect(await value("select count(*) from duckdb_tables() where database_name = 'file'")).toBe('1')
})

const usedType = "create type mood as enum('ok'); create type all_moods as mood[]; create schema s; create table keep(x all_moods, y int); insert into keep values (['ok'], 1); create table s.other(z int); insert into s.other values (2); attach ':memory:' as file"

it.each([
  { triggers: false, open: [] },
  { triggers: true, open: [] },
  { triggers: false, open: ['Query 1', 'Query 2'] },
  { triggers: true, open: ['Query 1'] }
])('is refused as Save to Database File writes it, with the comments it has for %o, and nothing is lost', async (comments) => {
  await run(usedType)
  const events = await run(memoryCopyScript({ from: 'memory', to: 'file', ...comments }))
  expect(errors(events)[0]).toMatch(/^Nothing was copied\./)
  expect(await value('select count(*) from memory.main.keep')).toBe('1')
})

it.each(['/* a */ copy from database memory to file', 'copy -- c\nfrom /* d */ database memory to file', 'copy from database `memory` to file', "pragma copy_database('memory', 'file')"])(
  'is refused however it is written: %s',
  async (sql) => {
    await run(usedType)
    expect(errors(await run(sql))[0]).toMatch(/^Nothing was copied\./)
    expect(await value('select count(*) from memory.main.keep')).toBe('1')
  }
)

it.each([
  { name: 'memory', typed: 'Memory' },
  { name: 'Sales', typed: 'sales' },
  { name: 'Äpfel', typed: 'ÄPFEL' }
])('is refused where the database $name is written $typed', async ({ name, typed }) => {
  if (name !== 'memory') await run(`attach ':memory:' as "${name}"; use "${name}"`)
  await run(usedType)
  for (const sql of [`copy from database "${typed}" to file`, `pragma copy_database('${typed}', 'file')`]) {
    const [error] = errors(await run(sql))
    expect(error).toMatch(/^Nothing was copied\./)
    expect(error).toMatch(new RegExp(`AS FROM "?${name}"?\\.main\\.keep;`))
  }
  expect(await value(`select count(*) from "${name}".main.keep`)).toBe('1')
})

it('says how to copy the tables where one of them uses the type, which can then not be made again', async () => {
  await run(usedType)
  const [error] = errors(await run('copy from database memory to file'))
  expect(error).not.toContain('CREATE OR REPLACE TYPE')
  const statements = error.split('\n').filter((line) => line.startsWith('CREATE '))
  expect(statements).toEqual([
    'CREATE SCHEMA IF NOT EXISTS file.s;',
    'CREATE TABLE file.main.keep AS FROM memory.main.keep;',
    'CREATE TABLE file.s.other AS FROM memory.s.other;'
  ])
  expect(errors(await run(statements.join('\n')))).toEqual([])
  expect(rowsOf(await run('select x, y, z from file.keep, file.s.other'))).toEqual([[['ok'], 1, 2]])
})

it('has the types that are made of one another made again in an order that works', async () => {
  await run("create type mood as enum('ok'); create type b as mood[]; create type a as struct(l b, m mood); create type z as a[]; attach ':memory:' as file")
  const [error] = errors(await run('copy from database memory to file'))
  const statements = error.split('\n').filter((line) => line.startsWith('CREATE '))
  expect(errors(await run(statements.join('\n')))).toEqual([])
  expect(errors(await run('copy from database memory to file'))).toEqual([])
  expect(await value("select count(*) from duckdb_types() where database_name = 'file' and not internal")).toBe('4')
})

it('looks at the database, and not at a schema of the same name', async () => {
  await run("attach ':memory:' as g; attach ':memory:' as file; use g; create type mood as enum('ok'); create type all_moods as mood[]; use memory; create schema g")
  expect(errors(await run('copy from database g to file'))[0]).toMatch(/^Nothing was copied\./)
  expect(await value('select 1')).toBe(1)
})
