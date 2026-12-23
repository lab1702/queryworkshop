// The scripts for indexes, triggers, sequences, types and schemas, and for a view whose columns DuckDB does not list.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PartScriptRequest } from '../src/engine/partScripts'
import { EngineSession } from '../src/engine/session'
import { end, errors, inSession, quoted } from './helpers/engineSession'

let session: EngineSession
const { run, value } = inSession(() => session)
beforeEach(async () => void (session = await EngineSession.open(':memory:')))
afterEach(() => session.close())

const made = async (sql: string): Promise<void> => {
  const events = await run(sql)
  expect(errors(events)).toEqual([])
  expect(end(events).status).toBe('ok')
}
type Part = Pick<PartScriptRequest, 'kind' | 'schema' | 'name' | 'table'>
const script = (action: 'create' | 'drop', part: Part, database = 'memory'): Promise<string> => session.scriptPart({ action, database, ...part })

const setup = `
  create schema sales; create table sales.o(id int, "a b" int); create table sales.log(id int);
  create unique index by_ab on sales.o("a b", id); comment on index sales.by_ab is 'it''s for the report';
  create trigger "On Insert" after insert on sales.o for each statement insert into sales.log select 1;
  create sequence sales."s q" start 100 increment by 5; comment on sequence sales."s q" is 'numbers';
  create type mood as enum('sad', 'it''s ok'); create type base as enum('x'); create type sales.pair as struct(m base, n int); comment on type mood is 'how';`

describe('a script', () => {
  it.each<[string, Part]>([
    ['an index', { kind: 'index', schema: 'sales', name: 'by_ab' }],
    ['a trigger', { kind: 'trigger', schema: 'sales', name: 'On Insert', table: 'o' }],
    ['a sequence', { kind: 'sequence', schema: 'sales', name: 's q' }],
    ['a type', { kind: 'type', schema: 'main', name: 'mood' }],
    ['a type in a schema, made of another', { kind: 'type', schema: 'sales', name: 'pair' }]
  ])('that drops %s, and one that makes it as it was, comment and all', async (_what, part) => {
    await made(setup)
    const create = await script('create', part)
    await made(await script('drop', part))
    await expect(script('create', part)).rejects.toThrow('no longer exists')
    await made(create)
    expect(await script('create', part)).toBe(create)
  })

  it('names what it drops in full, and what it makes for any database', async () => {
    await made(setup)
    expect(await script('drop', { kind: 'index', schema: 'sales', name: 'by_ab' })).toBe('DROP INDEX memory.sales.by_ab;')
    expect(await script('drop', { kind: 'trigger', schema: 'sales', name: 'On Insert', table: 'o' })).toBe('DROP TRIGGER "On Insert" ON memory.sales.o;')
    expect(await script('create', { kind: 'type', schema: 'main', name: 'mood' })).toBe("CREATE TYPE mood AS ENUM('sad', 'it''s ok');\n\nCOMMENT ON TYPE mood IS 'how';")
    expect(await script('create', { kind: 'sequence', schema: 'sales', name: 's q' })).toMatch(/^CREATE SEQUENCE sales\."s q" INCREMENT BY 5 .*START 100 /)
  })

  it('has a sequence go on from where it is, and says so', async () => {
    await made(`${setup} select nextval('sales."s q"')`)
    const part: Part = { kind: 'sequence', schema: 'sales', name: 's q' }
    const create = await script('create', part)
    expect(create).toMatch(/^-- START is the value that comes next, .* It was made with START 100\.\nCREATE SEQUENCE .*START 105 /)
    await made(`${await script('drop', part)} ${create}`)
    expect(await value('select nextval(\'sales."s q"\')')).toBe('105')
  })

  it.each([
    ['maxvalue 3', '1'],
    ['increment by 5 start 2 maxvalue 9', '2'],
    ['increment by -1 minvalue -2 maxvalue 5 start 0', '0'],
    ['start 9223372036854775807', '9223372036854775807']
  ])('has a sequence that was used up, made with %s, begin anew, and says so', async (options, start) => {
    await made(`create sequence done ${options}`)
    let events = await run("select nextval('done')")
    while (errors(events).length === 0) events = await run("select nextval('done')")
    const part: Part = { kind: 'sequence', schema: 'main', name: 'done' }
    const create = await script('create', part)
    expect(create).toMatch(/^-- It has given its last value, so that none comes next\. [^\n]+\nCREATE SEQUENCE done /)
    await made(`${await script('drop', part)} ${create}`)
    expect(await value("select nextval('done')")).toBe(start)
  })

  it('has one that was copied after it was used up begin with its first value', async () => {
    await made("create sequence up minvalue 2 maxvalue 3; create sequence down increment by -1 minvalue 1 maxvalue 3; select nextval('up') from range(2); select nextval('down') from range(3); attach ':memory:' as file; copy from database memory to file")
    for (const [name, first] of [['up', '2'], ['down', '3']]) {
      const create = await script('create', { kind: 'sequence', schema: 'main', name }, 'file')
      await made(`drop sequence memory.main.${name}; ${create}`)
      expect(await value(`select nextval('memory.main.${name}')`), name).toBe(first)
    }
  })

  it('has a sequence that begins again go on', async () => {
    await made("create sequence round maxvalue 2 cycle; select nextval('round') from range(2)")
    const part: Part = { kind: 'sequence', schema: 'main', name: 'round' }
    const create = await script('create', part)
    await made(`${await script('drop', part)} ${create}`)
    expect(await value("select nextval('round')")).toBe('1')
  })

  it('makes a trigger again whose schema has the name of its database, or of another', async () => {
    await made(
      `create schema sales; create table sales.t(i int); create table sales.log(i int); create trigger near after insert on sales.t for each statement insert into sales.log select 1;
       attach ':memory:' as sales; create schema sales.sales; create table sales.sales.t(i int); create table sales.sales.log(i int);
       create trigger tr after insert on sales.sales.t for each statement insert into sales.sales.log select 1`
    )
    for (const [database, name] of [['sales', 'tr'], ['memory', 'near']]) {
      const part: Part = { kind: 'trigger', schema: 'sales', name, table: 't' }
      const create = await script('create', part, database)
      expect(create).toContain(`INSERT INTO ${database}.sales.log`)
      expect(await session.script({ action: 'create', database, schema: 'sales', name: 't' })).toContain(`INSERT INTO ${database}.sales.log`)
      await made(await script('drop', part, database))
      await made(create)
      await made(`insert into ${database}.sales.t values (1)`)
      expect(await value(`select count(*) from ${database}.sales.log`)).toBe('1')
    }
  })

  it('makes and drops a schema', async () => {
    await made('create schema "Sales Data"')
    const part: Part = { kind: 'schema', schema: 'Sales Data', name: 'Sales Data' }
    expect(await script('create', part)).toBe('CREATE SCHEMA "Sales Data";')
    await made(await script('drop', part))
    await expect(script('drop', part)).rejects.toThrow('"Sales Data" no longer exists in "memory"')
  })

  it('has the database too where a schema has the name of one', async () => {
    await made("attach ':memory:' as sales; create schema memory.sales; create type memory.sales.x as int; create table memory.sales.t(a int); create index i on memory.sales.t(a)")
    expect(await script('create', { kind: 'type', schema: 'sales', name: 'x' })).toBe('CREATE TYPE memory.sales.x AS INTEGER;')
    expect(await script('create', { kind: 'index', schema: 'sales', name: 'i' })).toBe('CREATE INDEX i ON memory.sales.t(a);')
  })
})

// As in unreadableDatabase.test.ts: only where the extension is there or can be had.
const probe = await EngineSession.open(':memory:')
let hasSqlite = true
await probe.run({ type: 'run', tabId: 'tab', runId: 'probe', sql: 'load sqlite' }, (event) => {
  if (event.type === 'runEnd') hasSqlite = event.status === 'ok'
})
probe.close()

describe.skipIf(!hasSqlite)('a view of a SQLite file, whose columns DuckDB does not list', () => {
  it('is summarized and selected from by the columns it gives', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-view-'))
    try {
      await made(
        `attach ${quoted(join(dir, 'old.db'))} as old (type sqlite); create table old.t(a int, "b c" varchar); insert into old.t values (1, 'x');
         create view old.v as select a, "b c" from t`
      )
      const of = (action: 'select' | 'summarize'): Promise<string> => session.script({ action, database: 'old', schema: 'main', name: 'v' })
      expect(await of('select')).toContain('"b c"')
      const events = await run(await of('summarize'))
      expect(errors(events)).toEqual([])
      expect(events.filter((event) => event.type === 'rows').flatMap((event) => event.rows)).toHaveLength(2)
    } finally {
      await run('detach old', 'other')
      session.close()
      session = await EngineSession.open(':memory:')
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
