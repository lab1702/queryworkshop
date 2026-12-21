import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error Monaco has no types for this part of it, which Editor.tsx reaches through InsertAsSnippet.
import { SnippetParser } from '../node_modules/monaco-editor/esm/vs/editor/contrib/snippet/browser/snippetParser.js'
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
        create table orders(oid integer primary key, total decimal(10,2));
        create table staging(sid integer, sval varchar);
        create table customers(cid integer, cname varchar);
        create table src(zzz integer);
        create table excluded(yyy integer);
        create schema s2;
        create table s2.parts(pid integer);
        create macro "net$total"(a) as a * 2;
        create macro "zz$1"(a) as a * 2;
        create macro "a\\b}$"(a) as a * 2;
        create schema "s$1";
        create macro "s$1"."m$2"(a) as a;
        attach ':memory:' as "db$x";
        create macro "db$x".main."m$0"(a) as a;
      `
    },
    () => undefined
  )
  context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
})

afterAll(() => session.close())

/** Completes at the `|` in `sql`. */
function at(sql: string): CompletionItem[] {
  const offset = sql.indexOf('|')
  return complete(sql.replace('|', ''), offset, context).items
}

const labels = (sql: string, kind: CompletionItem['kind']): string[] =>
  at(sql)
    .filter((item) => item.kind === kind)
    .map((item) => item.label)
const columns = (sql: string): string[] => labels(sql, 'column')
const aliases = (sql: string): string[] => labels(sql, 'alias')

describe('a source in brackets after the USING of MERGE and DELETE', () => {
  it('knows the alias of a subquery', () => {
    const query = 'using (select sid, sval from staging)'
    expect(aliases(`merge into orders t ${query} as src on |`)).toEqual(['t', 'src'])
    expect(aliases(`with w as (select 1) merge into orders t ${query} as src on |`)).toEqual(['t', 'src', 'w'])
    expect(aliases(`delete from orders ${query} q where |`)).toEqual(['q'])
    expect(aliases(`delete from orders t ${query} q, customers c where |`)).toEqual(['t', 'q', 'c'])
    expect(aliases('merge into orders t using (values (1, 2)) v(a, b) on |')).toEqual(['t', 'v'])
  })

  it('does not take that alias for a table of the same name', () => {
    expect(columns('merge into orders t using (select sid from staging) as src on t.oid = src.|')).toEqual(['sid'])
    expect(columns('delete from orders using (select sid from staging) as src where oid = src.|')).toEqual(['sid'])
  })

  it('knows the tables of a join', () => {
    const join = '(staging s join customers c on s.sid = c.cid)'
    expect(columns(`delete from orders using ${join} where |`)).toEqual(['oid', 'total', 'sid', 'sval', 'cid', 'cname'])
    expect(aliases(`delete from orders using ${join} where |`)).toEqual(['s', 'c'])
    expect(columns(`delete from orders using ${join} where s.|`)).toEqual(['sid', 'sval'])
    expect(columns(`merge into orders t using ${join} on s.|`)).toEqual(['sid', 'sval'])
  })

  it('still takes the brackets of a join for a list of columns', () => {
    // The lists hold the names of tables: read as a source, those would bring their columns.
    for (const sql of [
      'select | from orders o join src using (staging, customers)',
      'select | from orders o join src using (staging, customers) join s2.parts using (staging)',
      'select | from orders o left join src using (staging)'
    ]) {
      expect(columns(sql)).toEqual(expect.arrayContaining(['oid', 'total', 'zzz']))
      expect(columns(sql)).not.toContain('sid')
      expect(columns(sql)).not.toContain('cid')
    }
    expect(columns('delete from orders using src join s2.parts using (staging, customers) where |')).toEqual([
      'oid',
      'total',
      'zzz',
      'pid'
    ])
    // MERGE can name its columns the same way, in place of ON.
    expect(columns('merge into orders using src using (staging) when matched then update set |')).toEqual(['oid', 'total', 'zzz'])
    expect(
      columns('merge into orders using (select 1 as oid) q using (staging) when matched then update set |')
    ).toEqual(['oid', 'total'])
    expect(columns('merge into orders using (src x join s2.parts y using (staging)) on |')).toEqual([
      'oid',
      'total',
      'zzz',
      'pid'
    ])
  })
})

describe('the columns of a table named outside a query', () => {
  const orders = ['oid', 'total']

  it('are offered in ALTER TABLE', () => {
    for (const sql of [
      'alter table orders drop column |',
      'alter table orders drop |',
      'alter table orders alter |',
      'alter table orders rename |',
      'alter table if exists orders drop column |',
      'alter table memory.main.orders drop column |',
      'alter table orders alter total type integer using |',
      'alter table orders alter total type integer using (|',
      'alter table orders alter total type integer using staging + |'
    ]) {
      expect(columns(sql), sql).toEqual(orders)
      expect(aliases(sql), sql).toEqual([])
    }
    expect(columns('alter table s2.parts drop column |')).toEqual(['pid'])
  })

  it('are offered in CREATE INDEX', () => {
    for (const sql of [
      'create index i on orders (|)',
      'create unique index if not exists i on orders (oid, |)',
      'create index i on orders using art (|)'
    ]) {
      expect(columns(sql), sql).toEqual(orders)
      expect(aliases(sql), sql).toEqual([])
    }
  })

  it('are offered in COPY', () => {
    expect(columns("copy orders (|) to 'x.csv'")).toEqual(orders)
    expect(columns("copy orders (oid, |) from 'x.csv'")).toEqual(orders)
    expect(columns("copy orders to 'x' (format parquet, partition_by (|))")).toEqual(orders)
    expect(aliases("copy orders (|) to 'x.csv'")).toEqual([])
    // A query, and the words of COPY FROM DATABASE, are not such a table.
    expect(columns("copy (select | from staging) to 'x.csv'")).toEqual(['sid', 'sval'])
    expect(aliases('copy (select 1) |')).toEqual([])
    expect(columns('copy from database a to |')).toEqual([])
  })

  it('are not offered while the table itself is being typed', () => {
    expect(columns('copy orders|')).toEqual([])
    expect(columns('create index i on orders|')).toEqual([])
    expect(labels('create index i on orders|', 'table')).toContain('orders')
  })

  it('does not take the ON of a join in CREATE TABLE ... AS for that of an index', () => {
    expect(columns('create table t as select | from orders o join src on staging = 1')).toEqual(['oid', 'total', 'zzz'])
  })
})

describe('excluded in ON CONFLICT DO UPDATE', () => {
  it('has the columns of the table inserted into', () => {
    const insert = 'insert into orders values (1, 2) on conflict (oid) do update set total = '
    expect(columns(insert + 'excluded.|')).toEqual(['oid', 'total'])
    expect(columns(insert + 'excluded.total where EXCLUDED.|')).toEqual(['oid', 'total'])
    expect(columns('insert into s2.parts as p select 1 on conflict do update set pid = excluded.|')).toEqual(['pid'])
    expect(aliases(insert + '|')).toEqual(['excluded'])
  })

  it('gives way to a name the statement gives itself, and means nothing elsewhere', () => {
    expect(
      columns('insert into orders select * from staging excluded on conflict (oid) do update set total = excluded.|')
    ).toEqual(['sid', 'sval'])
    expect(columns('select excluded.| from orders')).toEqual(['yyy'])
    expect(aliases('merge into orders o using src on o.oid = zzz when matched then update set |')).toEqual(['o'])
  })
})

describe('a macro with a $ in its name', () => {
  /** What the editor puts in the script for the function suggested as `label` at the `|`, and where the cursor goes. */
  const inserted = (sql: string, label: string): { text: string; cursor: number } => {
    const item = at(sql).find((candidate) => candidate.kind === 'function' && candidate.label === label)!
    expect(item.snippet).toBe(true)
    const snippet = new SnippetParser().parse(item.insertText)
    return { text: snippet.toString(), cursor: snippet.offset(snippet.placeholders[0]) }
  }

  it('is put in the script by its own name, with the cursor in its brackets', () => {
    for (const [sql, label, text] of [
      ['select net|', 'net$total', '"net$total"()'],
      ['select zz|', 'zz$1', '"zz$1"()'],
      ['select |', 'a\\b}$', '"a\\b}$"()'],
      ['select |', 's$1.m$2', '"s$1"."m$2"()'],
      ['select |', 'db$x.main.m$0', '"db$x".main."m$0"()'],
      ['select "s$1".|', 'm$2', '"m$2"()']
    ]) {
      expect(inserted(sql, label), label).toEqual({ text, cursor: text.length - 1 })
    }
  })

  it('is written as it is where the brackets are already there, as that is no snippet', () => {
    const item = at('select net|(1)').find(({ label }) => label === 'net$total')
    expect(item).toMatchObject({ insertText: '"net$total"' })
    expect(item?.snippet).toBeUndefined()
  })
})
