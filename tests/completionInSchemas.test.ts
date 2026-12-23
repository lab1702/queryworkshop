/**
 * Completion and hovers in a query window whose current schema is not main, and in one that has temporary tables. Each
 * name completion writes is run in DuckDB itself, in such a window, to see that it is the table the list said it was.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { complete, sortText } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import { nameHelp } from '../src/shared/sqlHelp'
import { completionOver } from './helpers/completionOver'
import { end, inSession, rowsOf } from './helpers/engineSession'

const { opened } = completionOver(`
  attach ':memory:' as w;
  create schema w.sales;
  create table w.main.orders as select 'main.orders' as place, 1 as in_main;
  create table w.sales.orders as select 'sales.orders' as place, 1 as in_sales;
  create table w.main.people as select 'main.people' as place, 1 as person;
  create table w.main.places as select 'main.places' as place, 1 as of_place;
  create macro w.main.rate() as 'main.rate';
  create macro w.sales.rate() as 'sales.rate';
  create macro w.main.listed() as table select 'main.listed' as place;
  create table memory.main.far as select 'memory.far' as place;
`)
const { run } = inSession(() => opened().session)

/** A window in w.main or w.sales that has run `setup`, and what completion knows of it. */
async function windowIn(schema: 'main' | 'sales', setup = ''): Promise<{ tabId: string; context: CompletionContext }> {
  const { context } = opened()
  const tabId = `${schema} ${setup}`
  const ended = end(await run(`use w.${schema}; ${setup}`, tabId))
  expect(ended.status).toBe('ok')
  return { tabId, context: { ...context, database: ended.database, schema: ended.schema, temporary: ended.temporary } }
}

const at = (sql: string, context: CompletionContext): CompletionItem[] =>
  complete(sql.replace('|', ''), sql.indexOf('|'), context).items
const hover = (sql: string, context: CompletionContext): string | undefined =>
  nameHelp(sql.replace('|', ''), sql.indexOf('|'), context)?.text.replaceAll('```sql\n', '').replaceAll('\n```', '').replaceAll('\\', '')
const columns = (sql: string, context: CompletionContext): string[] =>
  at(sql, context).flatMap(({ kind, label }) => (kind === 'column' ? [label] : []))

describe.each([
  ['main', ''],
  ['sales', ''],
  ['main', 'create temp table orders as select 1 as in_temp, \'temp.orders\' as place'],
  ['sales', 'create temp table orders as select 1 as in_temp, \'temp.orders\' as place; create temp view people as select \'temp.people\' as place']
] as const)('the names written in a window in w.%s after "%s"', (schema, setup) => {
  let tabId: string
  let context: CompletionContext
  beforeAll(async () => {
    ;({ tabId, context } = await windowIn(schema, setup))
  })

  /** What DuckDB reads in the window for each table suggested at the end of `sql`, by what the list says it is. */
  const read = async (sql: string): Promise<Record<string, unknown>> => {
    const found: Record<string, unknown> = {}
    for (const { kind, insertText, detail, label } of at(`${sql}|`, context)) {
      if (kind !== 'table' && kind !== 'view') continue
      const name = label.split('.').at(-1)!
      // "table in w.sales" for a bare name, "table in w" for one written with its schema, and "temporary table".
      const from = detail!.startsWith('temporary') ? 'temp' : (/ in w\.(\w+)$/.exec(detail!)?.[1] ?? label.split('.').at(-2)!)
      found[`${from}.${name}`] = rowsOf(await run(`${sql}${insertText}`, tabId)).at(0)?.at(0)
    }
    return found
  }

  it.each(['select place from ', 'select place from w.', 'select place from main.', 'select place from sales.', 'select place from w.main.'])(
    'are of the tables they are said to be, after "%s"',
    async (sql) => {
      const found = await read(sql)
      expect(Object.keys(found).length).toBeGreaterThan(0)
      for (const [table, place] of Object.entries(found)) expect(place, table).toBe(table)
    }
  )

  it('are of every table there is to name, each once', async () => {
    const temporary = (context.temporary ?? []).map(({ name }) => `temp.${name}`)
    const tables = ['main.orders', 'main.people', 'main.places', 'sales.orders', ...temporary]
    expect(Object.keys(await read('select place from ')).sort()).toEqual(tables.sort())
  })
})

describe('the order of tables whose names match alike', () => {
  /** The tables and macros called `name`, as the list has them from the top down. */
  const inOrder = async (sql: string, name: string, schema: 'main' | 'sales', setup = ''): Promise<string[]> => {
    const { context } = await windowIn(schema, setup)
    // Read again, as the setup may have made more.
    return at(sql, { ...context, catalog: await opened().session.catalog() })
      .filter(({ label, bare = label, kind }) => bare === name && kind !== 'column')
      .sort((a, b) => (sortText(a, '') < sortText(b, '') ? -1 : 1))
      .map(({ label }) => label)
  }

  it('has the temporary one first, then that of the current schema', async () => {
    const temporary = 'create temp table orders as select 1 as i; create schema w.archive; create table w.archive.orders(i int)'
    // "main.orders" and "archive.orders" would come first by the alphabet.
    expect(await inOrder('select * from ord|', 'orders', 'sales')).toEqual(['sales.orders', 'main.orders'])
    expect(await inOrder('select * from w.ord|', 'orders', 'sales')).toEqual(['orders', 'main.orders'])
    expect(await inOrder('select ra|', 'rate', 'sales')).toEqual(['sales.rate', 'main.rate'])
    expect(await inOrder('select * from ord|', 'orders', 'main', temporary)).toEqual(['orders', 'archive.orders', 'sales.orders', 'w.main.orders'])
  })
})

describe('in a window in another schema than main', () => {
  let context: CompletionContext
  let tabId: string
  beforeAll(async () => {
    ;({ tabId, context } = await windowIn('sales'))
  })

  it('a table and a macro of main are written with it, and found by their own name', () => {
    expect(at('select * from pe|', context).find(({ label }) => label === 'main.people')).toMatchObject({ insertText: 'main.people', bare: 'people' })
    expect(at('select ra|', context).flatMap(({ bare, insertText }) => (bare === 'rate' ? [insertText] : []))).toEqual(['main.rate($0)', 'sales.rate($0)'])
    expect(at('select * from memory.|', context).map(({ label }) => label)).toContain('far')
  })

  it('a macro after its database alone is one of the current schema, or is written with main', async () => {
    const inserts = at('select w.|', context).flatMap(({ kind, insertText }) => (kind === 'function' ? [insertText.replace('($0)', '()')] : []))
    expect(inserts).toEqual(['rate()', 'main.rate()'])
    for (const [index, place] of ['sales.rate', 'main.rate'].entries()) {
      expect(rowsOf(await run(`select w.${inserts[index]}`, tabId))).toEqual([[place]])
    }
  })

  it('a bare name, or one after its database, is taken for the table DuckDB reads', () => {
    expect(columns('select o.| from orders o', context)).toEqual(['place', 'in_sales'])
    expect(columns('select o.| from w.orders o', context)).toEqual(['place', 'in_sales'])
    expect(columns('select o.| from main.orders o', context)).toEqual(['place', 'in_main'])
    // DuckDB goes on to main for one that is not in the current schema.
    expect(columns('select p.| from people p', context)).toEqual(['place', 'person'])
    expect(hover('select * from ord|ers', context)).toBe('orders\nTable in w.sales, 2 columns')
    expect(hover('select ra|te()', context)).toContain('Macro in w.sales')
    expect(hover('select w.ra|te()', context)).toContain('Macro in w.sales')
    expect(hover('select main.ra|te()', context)).toContain('Macro in w.main')
  })
})

describe('the temporary tables of a window', () => {
  let context: CompletionContext
  beforeAll(async () => {
    ;({ context } = await windowIn(
      'main',
      'create temp table orders as select 1 as in_temp; create temp table "big one"(customer_id integer not null, total_qty bigint)'
    ))
  })

  it('are suggested by name, and their columns', () => {
    expect(at('select * from bi|', context).find(({ label }) => label === 'big one')).toMatchObject({
      kind: 'table',
      insertText: '"big one"',
      detail: 'temporary table'
    })
    expect(columns('select * from "big one" b where b.|', context)).toEqual(['customer_id', 'total_qty'])
    expect(columns('select | from "big one"', context)).toEqual(['customer_id', 'total_qty'])
    expect(at('select * from temp.|', context).map(({ label }) => label)).toEqual(expect.arrayContaining(['orders', 'big one']))
  })

  it('come before a table of the same name, as DuckDB has it', () => {
    for (const name of ['orders', 'main.orders', 'temp.orders', 'temp.main.orders']) {
      expect(columns(`select o.| from ${name} o`, context), name).toEqual(['in_temp'])
    }
    for (const name of ['w.orders', 'w.main.orders']) expect(columns(`select o.| from ${name} o`, context), name).toEqual(['place', 'in_main'])
  })

  it('are told of as such by the mouse, and so are their columns', () => {
    expect(hover('select * from ord|ers', context)).toBe('orders\nTemporary table of this query window, 1 column')
    expect(hover('select customer|_id from "big one"', context)).toBe('customer_id INTEGER NOT NULL\nColumn of big one')
  })

  it('are in no other window', () => {
    const { context: other } = opened()
    expect(at('select * from bi|', { ...other, database: 'w' }).map(({ label }) => label)).not.toContain('big one')
  })
})
