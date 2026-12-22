/** What is listed of databases, tables and functions, and that no macro or setting of the user’s changes it. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, errors, inSession, rowsOf } from './helpers/engineSession'

let session: EngineSession
const { run } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
})

describe('the utility connection', () => {
  it('is not misled by macros named as DuckDB’s own catalog functions', async () => {
    await run('create table t(i int)', 'setup')
    await run(
      "create macro duckdb_tables() as table select 'x' as database_name; " +
        "create macro duckdb_databases() as table select 'x' as database_name; " +
        "create macro duckdb_keywords() as table select 'x' as keyword_name; " +
        'create macro lower(s) as 1',
      'setup'
    )
    const memory = (await session.catalog()).find((database) => database.name === 'memory')
    expect(memory?.objects.map((object) => object.name)).toEqual(['t'])
    expect(await session.script({ action: 'selectTop', database: 'memory', schema: 'main', name: 't' })).toMatch(/FROM memory\.main\.t /)
    expect((await session.vocabulary()).keywords.some((keyword) => keyword.name === 'select')).toBe(true)
  })
})

describe('the functions the editor is given to suggest', () => {
  it("are DuckDB's own, with those named in capitals, and none of the user's macros", async () => {
    const made = await run(
      "attach ':memory:' as archive; create macro archive.main.arch_fx(x) as x + 1; create schema s2; " +
        'create macro s2.s2_fx(x) as x; create macro MyFx(x) as x + 2; create macro my_fx(x) as x + 3',
      'other'
    )
    expect(errors(made)).toEqual([])
    const names = (await session.vocabulary()).functions.map((fn) => fn.name)
    for (const macro of ['arch_fx', 's2_fx', 'MyFx', 'myfx', 'my_fx']) expect(names).not.toContain(macro)
    expect(names).toContain('formatReadableSize')
    expect(names).toContain('sum')
    expect(names).toContain('read_parquet')
    // DuckDB's own macros are still among them.
    expect((await session.vocabulary()).functions.some((fn) => fn.kind === 'macro')).toBe(true)
  })
})

it("lists databases, tables and columns, and scripts them, the same whatever another window's default_order", async () => {
  const setup =
    "attach ':memory:' as b; attach ':memory:' as a; create table people(id int, first_name text, last_name text, age int); create table animals(z int, a int); " +
    'create index by_name on people(first_name); create index by_age on people(age); create macro m(x) as x, (x, y) as x + y; create macro d(x) as x'
  expect(end(await run(setup)).status).toBe('ok')
  const everything = async (): Promise<unknown> => {
    const of = { database: 'memory', schema: 'main', name: 'people' }
    const scripts: string[] = []
    for (const action of ['select', 'insert', 'summarize', 'create'] as const) scripts.push(await session.script({ ...of, action }))
    return { catalog: await session.catalog(), vocabulary: await session.vocabulary(), scripts }
  }
  const before = await everything()
  expect(end(await run("set default_order = 'DESC'", 'other')).status).toBe('ok')
  expect(rowsOf(await run('select x from (values (1), (2)) v(x) order by x', 'other'))).toEqual([[2], [1]])
  expect(await everything()).toEqual(before)
})
