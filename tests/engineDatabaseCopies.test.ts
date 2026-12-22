// COPY FROM DATABASE where DuckDB would fail for good on it, and lose all that is in memory.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { copiedDatabase } from '../src/engine/databaseCopies'
import { EngineSession } from '../src/engine/session'
import { end, errors, inSession } from './helpers/engineSession'

let session: EngineSession
const { run, value } = inSession(() => session)
beforeEach(async () => void (session = await EngineSession.open(':memory:')))
afterEach(() => session.close())

it('knows the statement by its first words, and the database by its name as SQL has it', () => {
  expect(copiedDatabase('COPY FROM DATABASE memory TO file')).toBe('memory')
  expect(copiedDatabase(' copy  from\ndatabase "my ""db" to file (SCHEMA)')).toBe('my "db')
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
