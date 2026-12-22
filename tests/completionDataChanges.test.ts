/** What completion knows of the tables in MERGE, DELETE ... USING and INSERT ... ON CONFLICT DO UPDATE. */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'

const WAREHOUSE = `
  create table orders(oid integer primary key, total decimal(10,2));
  create table staging(sid integer, sval varchar);
  create table customers(cid integer, cname varchar);
  create table src(zzz integer);
  create table excluded(yyy integer);
  create schema s2;
  create table s2.parts(pid integer);
`

describe('the UPDATE of ON CONFLICT DO UPDATE and of MERGE', () => {
  const { labels } = completionOver(
    'create table orders(id integer, total integer); create table customers(cid integer, name varchar)'
  )

  const conflict = 'insert into orders values (1, 2) on conflict do update '
  const merge = 'merge into orders o using customers c on o.id = c.cid when matched then update '

  it('offers SET right after it, not a list of tables to update', () => {
    for (const start of [conflict, merge]) {
      expect(labels(start + '|', 'keyword')).toContain('SET')
      expect(labels(start + '|', 'column')).toContain('total')
    }
  })

  it('takes neither SET for a table nor the column being set for its alias', () => {
    for (const start of [conflict, merge]) {
      expect(labels(start + 'set total = |', 'alias')).not.toContain('total')
    }
    // The aliases the MERGE does name are still known.
    expect(labels(merge + 'set total = c.|', 'column')).toEqual(['cid', 'name'])
  })

  it('still reads the table of an UPDATE statement', () => {
    expect(labels('update |', 'table')).toContain('orders')
    expect(labels('update orders o set total = o.|', 'column')).toEqual(['id', 'total'])
  })
})

describe('excluded in ON CONFLICT DO UPDATE', () => {
  const { labels } = completionOver(WAREHOUSE)
  const columns = (sql: string): string[] => labels(sql, 'column')
  const aliases = (sql: string): string[] => labels(sql, 'alias')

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

describe('a source in brackets after the USING of MERGE and DELETE', () => {
  const { labels } = completionOver(WAREHOUSE)
  const columns = (sql: string): string[] => labels(sql, 'column')
  const aliases = (sql: string): string[] => labels(sql, 'alias')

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
