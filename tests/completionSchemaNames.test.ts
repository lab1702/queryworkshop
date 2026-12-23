/**
 * The names completion writes for tables, views and macros whose schema has the name of a database, which DuckDB
 * refuses as ambiguous unless their database is written too. Each name is run in DuckDB itself.
 */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'
import { end, inSession, rowsOf, texts } from './helpers/engineSession'

/** Each table and macro gives the place it is in, to tell which one DuckDB found. */
const { at, opened } = completionOver(`
  attach ':memory:' as sales;
  create schema sales.sales;
  create table sales.sales.orders as select 'sales.sales' as place;
  create macro sales.sales.discount() as 'sales.sales';
  create macro sales.sales.recent() as table select 'sales.sales' as place;
  create schema memory.system;
  create table memory.system.logs as select 'memory.system' as place;
  create schema memory."Temp";
  create view memory."Temp".tally as select 'memory.Temp' as place;
  create schema memory."Sales";
  create table memory."Sales".leads as select 'memory.Sales' as place;
  create macro memory."Sales".margin() as 'memory.Sales';
  create schema memory.plain;
  create table memory.plain.notes as select 'memory.plain' as place;
`)
const { run } = inSession(() => opened().session)

/** What DuckDB gives for `sql` run in the database `database`, or the error it gives. */
async function runs(sql: string, database: string): Promise<unknown> {
  const events = await run(`use ${database}.main; ${sql}`)
  return end(events).status === 'ok' ? rowsOf(events) : texts(events)
}

/** The text completion puts in for the table, view or macro called `object`, at the `|` of `sql`, with a call's brackets closed. */
function written(sql: string, object: string, database: string): string | undefined {
  return at(sql, database)
    .find((item) => item.kind !== 'keyword' && item.label.split('.').at(-1) === object)
    ?.insertText.replace('($0)', '()')
}

describe('a name whose schema has the name of a database', () => {
  it.each([
    ['sales', 'select place from ord|', 'orders', 'sales.sales.orders', 'select place from', 'sales.sales'],
    ['sales', 'select place from rec|', 'recent', 'sales.sales.recent()', 'select place from', 'sales.sales'],
    ['sales', 'select disc|', 'discount', 'sales.sales.discount()', 'select', 'sales.sales'],
    ['memory', 'select place from lo|', 'logs', 'memory.system.logs', 'select place from', 'memory.system'],
    ['memory', 'select place from tal|', 'tally', 'memory.Temp.tally', 'select place from', 'memory.Temp'],
    ['memory', 'select place from lea|', 'leads', 'memory.Sales.leads', 'select place from', 'memory.Sales'],
    ['memory', 'select marg|', 'margin', 'memory.Sales.margin()', 'select', 'memory.Sales']
  ])('is written with its database, which DuckDB finds: in %s, %s', async (database, sql, object, wanted, query, place) => {
    const name = written(sql, object, database)
    expect(await runs(`${query} ${name}`, database)).toEqual([[place]])
    expect(name).toBe(wanted)
  })

  it('is left without its database where its schema names none', async () => {
    const name = written('select place from no|', 'notes', 'memory')
    expect(name).toBe('plain.notes')
    expect(await runs(`select place from ${name}`, 'memory')).toEqual([['memory.plain']])
  })
})
