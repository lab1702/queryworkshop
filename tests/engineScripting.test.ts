import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { RunEvent } from '../src/shared/protocol'

let session: EngineSession

async function run(sql: string, tabId = 'tab', database?: string): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  await session.run({ type: 'run', tabId, runId: crypto.randomUUID(), sql, database }, (event) => events.push(event))
  return events
}

const status = (events: RunEvent[]): string => (events.at(-1) as Extract<RunEvent, { type: 'runEnd' }>).status
const rows = (events: RunEvent[]): unknown[][] => events.flatMap((event) => (event.type === 'rows' ? event.rows : []))
const create = (database: string, schema: string, name: string): Promise<string> =>
  session.script({ action: 'create', database, schema, name })

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  // A schema called as a database is: DuckDB's own "other.name" could then mean either.
  const setup = await run(`
    attach ':memory:' as other;
    create schema other.other;
    create table other.other.t(i integer);
    create index by_i on other.other.t(i);
    create view other.other.vv as select 1 as x;
    create view other.other."v v" (a, b) as select 1, 2;
    create schema memory.other;
    create view memory.other.mv as select 3 as x;
    create schema other.plain;
    create view other.plain.pv as select 4 as x;
  `)
  expect(status(setup)).toBe('ok')
})

afterAll(() => session.close())

describe('CREATE script for an object in a schema named like an attached database', () => {
  it('names the database of a view too, so that the script runs', async () => {
    const sql = await create('other', 'other', 'vv')
    expect(sql).toBe('CREATE VIEW other.other.vv AS\nSELECT 1 AS x;')
    expect(status(await run('drop view other.other.vv'))).toBe('ok')
    // In a window on that database, where "other.vv" alone is refused as ambiguous.
    expect(status(await run(sql, 'there', 'other'))).toBe('ok')
    expect(rows(await run('select x from other.other.vv'))).toEqual([[1]])
  })

  it('does so for a view with a quoted name and a list of column names', async () => {
    const sql = await create('other', 'other', 'v v')
    expect(sql.startsWith('CREATE VIEW other.other."v v"(a, b) AS')).toBe(true)
    expect(status(await run('drop view other.other."v v"'))).toBe('ok')
    expect(status(await run(sql, 'there', 'other'))).toBe('ok')
    expect(rows(await run('select a, b from other.other."v v"'))).toEqual([[1, 2]])
  })

  it('puts a view back in its own database, not in the one of that name', async () => {
    const sql = await create('memory', 'other', 'mv')
    expect(sql.startsWith('CREATE VIEW memory.other.mv AS')).toBe(true)
    expect(status(await run('drop view memory.other.mv'))).toBe('ok')
    expect(status(await run(sql))).toBe('ok')
    expect(rows(await run('select x from memory.other.mv'))).toEqual([[3]])
  })

  it('still does so for a table and its indexes', async () => {
    expect(await create('other', 'other', 't')).toBe('CREATE TABLE other.other.t(i INTEGER);\n\nCREATE INDEX by_i ON other.other.t(i);')
  })

  it('leaves a view alone whose schema no database is named like', async () => {
    expect((await create('other', 'plain', 'pv')).startsWith('CREATE VIEW plain.pv AS')).toBe(true)
  })
})
