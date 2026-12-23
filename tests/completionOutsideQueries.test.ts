/** Completion in statements that name a table or file outside a query: ALTER TABLE, CREATE INDEX, COPY, INSTALL. */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'

describe('the columns of a table named outside a query', () => {
  const { labels } = completionOver(`
    create table orders(oid integer primary key, total decimal(10,2));
    create table staging(sid integer, sval varchar);
    create table customers(cid integer, cname varchar);
    create table src(zzz integer);
    create table excluded(yyy integer);
    create schema s2;
    create table s2.parts(pid integer);
  `)
  const columns = (sql: string): string[] => labels(sql, 'column')
  const aliases = (sql: string): string[] => labels(sql, 'alias')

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
    expect(columns("copy orders (oid, |) from 'x.csv'")).toEqual(orders.slice(1))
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

describe('the FROM of COPY and INSTALL', () => {
  const { labels } = completionOver(`
    create table orders(id integer, status varchar, total decimal(10,2), tags varchar[]);
    create table customers(id integer, name varchar);
    attach ':memory:' as archive;
  `)
  const ORDERS = ['id', 'status', 'total', 'tags']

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
    expect(labels("copy (select | from 'f.csv' d) to 'g.csv' (format csv)", 'alias')).toEqual(['d'])
    expect(labels('copy (select * from |', 'table')).toContain('customers')
  })
})
