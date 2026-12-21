import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { complete } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'

let session: EngineSession
let context: CompletionContext

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  await session.run(
    {
      type: 'run',
      tabId: 'setup',
      runId: 'setup',
      sql: `
        create table orders(id integer, status varchar, total decimal(10,2), tags varchar[]);
        create table customers(id integer, name varchar);
        create table o(zzz integer);
        create table u("Äb" integer, "äb" integer);
        attach ':memory:' as "Äpfel";
        attach ':memory:' as "äpfel";
        attach ':memory:' as archive;
        create schema s2;
        create schema only_macros;
        create macro archive.main.arch_fx(x) as x + 1;
        create macro archive.main.arch_tm() as table select 1 as a;
        create macro s2.s2_fx(x) as x + 1;
        create macro only_macros.om_fx(x) as x + 1;
        create macro MyFx(x) as x + 2;
        create macro "my fx"(x) as x + 3;
        create macro s2."Ödd"(x) as x + 4;
        create macro main_tm() as table select 1 as b;
      `
    },
    () => undefined
  )
  context = {
    catalog: await session.catalog(),
    database: 'memory',
    vocabulary: await session.vocabulary()
  }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string, database = 'memory'): CompletionItem[] {
  const offset = sql.indexOf('|')
  const text = sql.replace('|', '')
  return complete(text, offset, { ...context, database }).items
}

const labels = (sql: string, kind?: CompletionItem['kind']): string[] =>
  at(sql)
    .filter((item) => kind === undefined || item.kind === kind)
    .map((item) => item.label)

/** What each function suggested at the `|` puts in the script, by its label. */
const inserts = (sql: string, database = 'memory'): Map<string, string> =>
  new Map(at(sql, database).flatMap((item) => (item.kind === 'function' ? [[item.label, item.insertText]] : [])))

const ORDERS = ['id', 'status', 'total', 'tags']

describe('a PIVOT statement with several aggregates', () => {
  it('suggests no table after a comma in its USING list', () => {
    for (const sql of [
      'pivot orders on status using sum(total), |',
      'pivot orders on status using sum(total), m|',
      'select * from (pivot orders on status using sum(total), |',
      'with p as (pivot orders on status using sum(total), |'
    ]) {
      expect(labels(sql, 'column'), sql).toEqual(ORDERS)
      expect(labels(sql, 'keyword').length, sql).toBeGreaterThan(0)
    }
  })

  it('still suggests a table after a comma of DELETE ... USING or of a FROM list', () => {
    expect(labels('delete from orders using customers, |')).toContain('customers')
    expect(labels('delete from orders using customers, |', 'keyword')).toEqual([])
    expect(labels('select * from orders, |', 'keyword')).toEqual([])
  })
})

describe('names that differ only in the case of a letter outside A to Z', () => {
  it('offers both, as DuckDB keeps both', () => {
    expect(labels('use |', 'database')).toEqual(expect.arrayContaining(['Äpfel', 'äpfel']))
    expect(labels('select | from u', 'column')).toEqual(['Äb', 'äb'])
  })

  it('still offers a name once when the same name is found twice', () => {
    expect(labels('select | from orders, orders o2', 'column').filter((name) => name === 'id')).toEqual(['id'])
  })
})

describe('the alias of a file read as a table', () => {
  it('hides the table of the same name', () => {
    expect(labels("select o.| from 'orders.csv' o", 'column')).toEqual([])
    expect(labels("select o.| from 'orders.csv' as o", 'column')).toEqual([])
    // The table itself, where no file takes its name.
    expect(labels('select o.| from o', 'column')).toEqual(['zzz'])
  })

  it('is offered as an alias', () => {
    expect(labels("select | from 'orders.csv' as d", 'alias')).toEqual(['d'])
    expect(labels("select | from 'orders.csv' d join customers c on d.id = c.id", 'alias')).toEqual(['d', 'c'])
  })

  it('leaves the tables after it in the FROM list', () => {
    expect(labels("select c.| from 'orders.csv' d, customers c", 'column')).toEqual(['id', 'name'])
  })
})

describe('the FROM of COPY and INSTALL', () => {
  it('takes no option after the file for an alias', () => {
    for (const sql of [
      "copy orders from 'f.csv' delimiter ',' |",
      "copy orders from 'f.csv' delimiter ',' header |",
      "COPY orders FROM 'f.csv' DELIMITER ',' |",
      "install httpfs from 'https://example.com/repo' |",
      "force install httpfs from 'https://example.com/repo' |",
      'copy from database memory to archive |'
    ]) {
      expect(labels(sql, 'alias'), sql).toEqual([])
    }
  })

  it('gives the general list for the file or repository, not the list of tables', () => {
    for (const sql of ['copy orders from |', 'install httpfs from |', 'copy from |']) {
      // The list of tables after FROM holds no keywords; this one has DATABASE for COPY FROM DATABASE.
      expect(labels(sql, 'keyword'), sql).toContain('DATABASE')
    }
  })

  it('still reads the tables of a query in COPY', () => {
    expect(labels('copy (select x.| from orders x) to \'f.csv\'', 'column')).toEqual(ORDERS)
    expect(labels("copy (select * from 'f.csv' d) to 'g.csv' (format |", 'alias')).toEqual(['d'])
    expect(labels('copy (select * from |', 'table')).toContain('customers')
  })
})

describe('a list or struct in a join condition', () => {
  it('takes a comma inside it for one between values, not tables', () => {
    for (const sql of [
      "select * from orders o join customers c on o.tags = ['a', |",
      "select * from orders o join customers c on o.tags = ['a', [1, 2], |",
      "select * from orders o join customers c on o.id = {'k': 1, |",
      "select * from orders o join customers c on o.tags = [f(1, 2), |"
    ]) {
      expect(labels(sql, 'column'), sql).toEqual(expect.arrayContaining(['status', 'name']))
      expect(labels(sql, 'keyword').length, sql).toBeGreaterThan(0)
    }
  })

  it('still takes a comma after it for one that brings another table', () => {
    const condition = "select * from orders o join customers c on o.tags = ['a', 'b']"
    expect(labels(`${condition}, |`, 'keyword')).toEqual([])
    expect(labels(`${condition}, customers c2 where c2.|`, 'column')).toEqual(['id', 'name'])
  })

  it('still reads a FROM list in a subquery inside a list', () => {
    expect(labels('select [(select 1 from orders, |)]', 'keyword')).toEqual([])
  })

  it('takes a list or struct left unclosed before a FROM to end there', () => {
    for (const sql of [
      'select [1, 2 from orders, |',
      'select [1, [2 from orders o join customers c on true, |',
      "select {'a': 1 from orders o join customers c on true, |",
      'select [1, 2 from orders where id = 1 union select 1 from orders, |'
    ]) {
      expect(labels(sql, 'table'), sql).toContain('customers')
      expect(labels(sql, 'keyword'), sql).toEqual([])
    }
    expect(labels('select [1, 2 from orders, customers c where c.|', 'column')).toEqual(['id', 'name'])
  })

  it('keeps a list or struct open across words that can stand in it', () => {
    // WITH, and a struct key named VALUES, can stand in a list; the list's comma separates values.
    for (const sql of [
      "select * from orders o join customers c on o.id = [x::timestamp with time zone, |",
      'select * from orders o join customers c on o.id = {values: 1, |'
    ]) {
      expect(labels(sql, 'keyword').length, sql).toBeGreaterThan(0)
    }
  })

  it('keeps a list open across a reserved word used as a column name, and the FROM of IS DISTINCT FROM', () => {
    for (const sql of [
      'select * from orders o join customers c on o.tags = [x.from, |',
      'select * from orders o join customers c on o.tags = [x.order, |',
      'select * from orders o join customers c on o.tags = [x.on, |',
      'select * from orders o join customers c on o.id = {\'k\': x.limit, |',
      'select * from orders o join customers c on [o.id is distinct from c.id, |',
      'select * from orders o join customers c on [o.id is not distinct from c.id, |'
    ]) {
      expect(labels(sql, 'column'), sql).toEqual(expect.arrayContaining(['status', 'name']))
      expect(labels(sql, 'keyword').length, sql).toBeGreaterThan(0)
    }
  })

  it('takes brackets closed without their kind ever opened in time that grows with their number only', () => {
    // Many lists left open, then as many round brackets that close nothing: each must not
    // search every list still open.
    const sql = `select ${'['.repeat(200000)}${')'.repeat(200000)} from orders, |`
    const began = performance.now()
    expect(labels(sql, 'table')).toContain('customers')
    expect(performance.now() - began).toBeLessThan(2000)
  })
})

describe('a join in brackets', () => {
  it("suggests the first table's columns after its alias", () => {
    expect(labels('select * from (orders x join customers c on x.id = c.id) where x.|', 'column')).toEqual(ORDERS)
    // The alias, not the table named o.
    expect(labels('select * from (orders o join customers c on o.id = c.id) where o.|', 'column')).toEqual(ORDERS)
    expect(labels('select * from ((orders x join customers c on x.id = c.id)) where x.|', 'column')).toEqual(ORDERS)
    expect(
      labels('select * from customers k join (orders x join customers c on x.id = c.id) on true where x.|', 'column')
    ).toEqual(ORDERS)
  })

  it('is seen as near as the other tables of its query', () => {
    // The x of the join in brackets, not the x of the query around the subquery.
    const inner = 'select * from orders x where exists (select 1 from (customers x join orders y on true) where x.|)'
    expect(labels(inner, 'column')).toEqual(['id', 'name'])
    expect(labels(inner.replace('(customers x', '((customers x').replace('true)', 'true))'), 'column')).toEqual([
      'id',
      'name'
    ])
    // The x of the JOIN inside the brackets too.
    const joined = 'select * from orders x where exists (select 1 from (orders y join customers x on true) where x.|)'
    expect(labels(joined, 'column')).toEqual(['id', 'name'])
    // In the ON inside the brackets as well.
    expect(labels('select * from orders x where exists (select 1 from (customers x join orders y on x.|', 'column')).toEqual(
      ['id', 'name']
    )
  })

  it('hides the tables inside from the query around it when it has an alias of its own', () => {
    // DuckDB knows the tables of (customers x JOIN ...) j by j alone: the x is the outer query's.
    const aliased =
      'select * from orders x where exists (select 1 from (customers x join orders y on true) j where x.|)'
    expect(labels(aliased, 'column')).toEqual(ORDERS)
    expect(labels(aliased.replace(') j', ') as j'), 'column')).toEqual(ORDERS)
    expect(labels(aliased.replace(') j', ')'), 'column')).toEqual(['id', 'name'])
    // Inside the brackets, in the ON, the tables there are still the nearest.
    expect(
      labels('select * from orders x where exists (select 1 from (customers x join orders y on x.| ) j)', 'column')
    ).toEqual(['id', 'name'])
  })

  it('is one only when a JOIN stands directly in the brackets', () => {
    // A UNION whose first query is in brackets: its q is no table of the query around it.
    const union =
      'select * from orders q where exists (select 1 from ((select 1) union select 1 from customers q) s where q.|)'
    expect(labels(union, 'column')).toEqual(ORDERS)
    // A join in brackets inside brackets is still one, for the brackets around it too.
    const nested =
      'select * from customers x where exists (select 1 from ((orders x join customers c on true)) where x.|)'
    expect(labels(nested, 'column')).toEqual(ORDERS)
    const followed =
      'select * from customers x where exists (select 1 from ((orders x join customers c on true) join o on true) where x.|)'
    expect(labels(followed, 'column')).toEqual(ORDERS)
    // Nor is the bracket of a UNION whose later branch has a JOIN: that JOIN is the branch's own.
    const unionJoin =
      'select * from orders q where exists (select 1 from ((select 1) union select 1 from customers q join o on true) where q.|)'
    expect(labels(unionJoin, 'column')).toEqual(ORDERS)
    const unionAll =
      'select * from orders q where q.id in (select 1 from ((select 1 as id) union all select o.zzz from o join customers q on true) where q.|)'
    expect(labels(unionAll, 'column')).toEqual(ORDERS)
  })

  it('takes a long run of brackets without running out of stack', () => {
    const deep = '('.repeat(20000)
    expect(() => at(`select * from ${deep}orders x where x.|`)).not.toThrow()
    expect(labels(`select * from ${deep}orders x join customers c on x.|`, 'column')).toEqual(ORDERS)
    expect(() => at(`select * from ${deep}select 1 as a) x where x.|`)).not.toThrow()
  })

  it('takes a join at every level of a long run of brackets in time that grows with their number only', () => {
    // Each table must not climb every join bracket above its own one at a time.
    const levels = 40000
    const sql = `select * from ${'('.repeat(levels)}orders x${' join customers c on true)'.repeat(levels)} where x.|`
    const began = performance.now()
    expect(labels(sql, 'column')).toEqual(ORDERS)
    expect(performance.now() - began).toBeLessThan(2000)
  })

  it('still takes a query in brackets for a subquery', () => {
    expect(labels('select * from (select 1 as a from orders) x where x.|', 'column')).toEqual(['a'])
    expect(labels('select * from (values (1)) x where x.|', 'column')).toEqual(['col0'])
    expect(labels('select * from ((select 1 as a) x join customers c on true) where c.|', 'column')).toEqual([
      'id',
      'name'
    ])
  })
})

describe("the user's macros", () => {
  it("writes a macro outside the main schema of the window's database with its schema, and database", () => {
    const found = inserts('select |')
    expect(found.get('archive.main.arch_fx')).toBe('archive.main.arch_fx($0)')
    expect(found.get('s2.s2_fx')).toBe('s2.s2_fx($0)')
    expect(found.get('s2.Ödd')).toBe('s2."Ödd"($0)')
    // Never by its bare name, by which DuckDB would not find it. This rests on the engine's
    // vocabulary holding DuckDB's own functions only.
    expect(found.has('arch_fx')).toBe(false)
    expect(found.has('s2_fx')).toBe(false)
  })

  it('offers a macro of the main schema by its name, whatever its case, quoted where it needs quotes', () => {
    const found = inserts('select |')
    expect(found.get('MyFx')).toBe('MyFx($0)')
    expect(found.get('my fx')).toBe('"my fx"($0)')
    expect(at('select |').find((item) => item.label === 'MyFx')?.detail).toBe('macro in memory.main')
  })

  it("goes by the window's database", () => {
    const found = inserts('select |', 'archive')
    expect(found.get('arch_fx')).toBe('arch_fx($0)')
    expect(found.get('memory.main.MyFx')).toBe('memory.main.MyFx($0)')
    expect(found.get('memory.s2.s2_fx')).toBe('memory.s2.s2_fx($0)')
  })

  it('offers table macros after FROM and the others in an expression', () => {
    expect(labels('select * from |', 'function')).toEqual(expect.arrayContaining(['main_tm', 'archive.main.arch_tm']))
    expect(labels('select * from |', 'function')).not.toContain('MyFx')
    expect(labels('select |', 'function')).not.toContain('main_tm')
  })

  it('leaves out the brackets when the call already has them', () => {
    expect(inserts('select s2|(1)').get('s2.s2_fx')).toBe('s2.s2_fx')
  })

  it('offers the macros of a schema or database after its name and a dot', () => {
    expect(inserts('select s2.|').get('s2_fx')).toBe('s2_fx($0)')
    expect(inserts('select s2.|').get('Ödd')).toBe('"Ödd"($0)')
    expect(inserts('select archive.|').get('arch_fx')).toBe('arch_fx($0)')
    expect(inserts('select archive.main.|').get('arch_fx')).toBe('arch_fx($0)')
    expect(inserts('select * from archive.|').get('arch_tm')).toBe('arch_tm($0)')
    expect(inserts('select * from archive.|').has('arch_fx')).toBe(false)
  })

  it('offers a schema that holds nothing but macros', () => {
    expect(labels('select * from |', 'schema')).toContain('only_macros')
  })

  it('suggests calls that run', async () => {
    for (const call of ['archive.main.arch_fx(1)', 's2.s2_fx(1)', 's2."Ödd"(1)', 'MyFx(1)', '"my fx"(1)']) {
      const events: { type: string }[] = []
      await session.run({ type: 'run', tabId: 'check', runId: call, sql: `select ${call}` }, (event) => events.push(event))
      expect(events.at(-1), call).toMatchObject({ type: 'runEnd', status: 'ok' })
    }
  })
})
