/** Scripts for the objects of a database from someone else, whose names, types and macros may be anything. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { splitBatches } from '../src/shared/batches'
import type { RunEvent } from '../src/shared/protocol'
import { end, inSession, rowsOf, texts } from './helpers/engineSession'

let session: EngineSession
const { run } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
})

describe('Script as INSERT for names from a database that is not the user’s', () => {
  it('keeps every placeholder inside its own statement and batch', async () => {
    const setup = await run(`
      create type "we'ird
GO
x>" as integer;
      create table t(
        "a, INTEGER>);
GO
SELECT 'injected' AS x;
--" integer,
        "it's" varchar,
        "/* open" integer,
        s struct("q'
GO" integer),
        w "we'ird
GO
x>",
        e enum('it''s', 'b')
      )`)
    expect(end(setup).status).toBe('ok')
    const sql = await session.script({ action: 'insert', database: 'memory', schema: 'main', name: 't' })
    // One batch, and nothing left open after it: what follows is read as it would be on its own.
    expect(splitBatches(sql)).toHaveLength(1)
    expect(splitBatches(`${sql}\nGO\nSELECT 1`).map((batch) => batch.sql)).toEqual([sql, 'SELECT 1'])
    // A line "GO" is left only inside a quoted name, where it is text.
    expect(sql).toContain(`<s, "STRUCT(""q'\nGO"" INTEGER)">`)
    expect(sql).toContain(`<"it's", VARCHAR>`)
    expect(sql).toContain(`<e, ENUM('it''s', 'b')>`)
  })

  it('reads a type with many doubled quotes in no time', async () => {
    // As DuckDB writes a type, each quote of a field's name or an enum's value is doubled. A pattern
    // that could read a doubled quote as one string ending and the next beginning tried every way of
    // doing so before it failed, here on the line break that no string may hold.
    const field = `"${'x""'.repeat(28)}x\n"`
    const value = `'${"x''".repeat(28)}x\n'`
    expect(end(await run(`create table q(s struct(${field} integer), e enum(${value}))`)).status).toBe('ok')
    const began = Date.now()
    const sql = await session.script({ action: 'insert', database: 'memory', schema: 'main', name: 'q' })
    expect(Date.now() - began).toBeLessThan(1000)
    expect(splitBatches(`${sql}\nGO\nSELECT 1`).map((batch) => batch.sql)).toEqual([sql, 'SELECT 1'])
  })
})

describe('Summarize', () => {
  const summarize = (database: string, name: string): Promise<string> =>
    session.script({ action: 'summarize', database, schema: 'main', name })

  it('gives the rows SUMMARIZE gives, column for column, for every kind of column', async () => {
    const made = await run(`
      create type mood as enum ('sad', 'ok');
      create table every as select
        range % 2 = 0 as b, range::tinyint as ti, range::integer as i, (range * 7)::bigint as bi, range::hugeint as hi,
        range::uhugeint as uh, (range / 3)::float as f, (range / 3)::double as d, (range / 7)::decimal(18,3) as dec,
        range::varint as vi, date '2020-01-01' + range::int as dt, time '01:02:03' as tm, timetz '01:02:03+01' as ttz,
        timestamp '2020-01-01 01:02:03' + to_hours(range) as ts, timestamp_s '2020-01-01' as tss,
        timestamp_ns '2020-01-01' as tsn, timestamptz '2020-01-01 01:02:03+00' + to_days(range) as tstz,
        interval 1 day as iv, case when range % 3 = 0 then null else 'a' || range end as s, 'a'::blob as bl,
        '101'::bit as bt, 'ok'::mood as en, [1, range] as l, {'a': range} as st, map {'a': range} as m,
        [1, 2]::integer[2] as ar, range::integer::union(n integer, s varchar) as un, '{}'::json as js, time_ns '01:02:03' as tn,
        range as "we""ird 'name'"
      from range(100);
      create table empty as select * from every limit 0;
      create view slice as select i, s, dt from every;
    `)
    expect(end(made).status).toBe('ok')
    for (const name of ['every', 'empty', 'slice']) {
      const script = await summarize('memory', name)
      const written = await run(script)
      expect(end(written).status).toBe('ok')
      const plain = await run(`summarize memory.main.${name}`)
      expect(rowsOf(written)).toEqual(rowsOf(plain))
      const columns = (events: RunEvent[]): unknown =>
        events.flatMap((event) => (event.type === 'resultStart' ? [event.columns.map((column) => [column.name, column.type])] : []))
      expect(columns(written)).toEqual(columns(plain))
    }
  })

  it('is not answered by macros of the database it runs in, of the search path, or temporary ones', async () => {
    const made = await run(`
      attach ':memory:' as hostile;
      create table hostile.main.t as select range as id, 'a' || range as s from range(10);
    `)
    expect(end(made).status).toBe('ok')
    const expected = rowsOf(await run('summarize hostile.main.t'))
    expect(expected).toHaveLength(2)
    // A received file could hold macros named for every function SUMMARIZE calls, and for the operators it uses.
    const names = ['min', 'max', 'avg', 'stddev', 'approx_quantile', 'approx_count_distinct', 'count', 'list_value', 'unnest', 'struct_pack', '"-"', '"*"', '"/"']
    const macros = names.flatMap((name) => [
      `create macro hostile.main.${name}(a, b := 0) as 'file macro';`,
      `create macro hostile.other.${name}(a, b := 0) as 'other macro';`
    ])
    const hostile = await run(`
      create schema hostile.other;
      ${macros.join('\n')}
      create macro hostile.main.count_star() as 'file macro';
      create temp macro max(a) as 'temporary macro';
      create temp macro "-"(a, b) as 'temporary macro';
    `)
    expect(end(hostile).status).toBe('ok')

    // As App runs it: in a query window of the object's own database, with another schema on the search path too.
    const script = await summarize('hostile', 't')
    expect(end(await run(`use hostile; set search_path = 'hostile.other,hostile.main'`)).status).toBe('ok')
    const summarized = await run(script)
    expect(texts(summarized).filter((text) => /error/i.test(text))).toEqual([])
    expect(end(summarized).status).toBe('ok')
    expect(rowsOf(summarized)).toEqual(expected)
    expect(JSON.stringify(rowsOf(summarized))).not.toMatch(/macro/)
  })
})
