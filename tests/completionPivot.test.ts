/** What completion offers in PIVOT and UNPIVOT statements, and where PIVOT is another word than that. */
import { describe, expect, it } from 'vitest'
import { completionOver } from './helpers/completionOver'

const { at, labels } = completionOver(`
  create table orders(id integer, status varchar, total decimal(10,2));
  create table customers(id integer, name varchar);
`)

const ORDERS = ['id', 'status', 'total']

describe('PIVOT and UNPIVOT statements', () => {
  it('suggests the pivoted table after PIVOT', () => {
    expect(labels('pivot |', 'table')).toContain('orders')
    expect(labels('unpivot |', 'table')).toContain('orders')
    // A table position, where keywords are not offered.
    expect(labels('pivot |', 'keyword')).toEqual([])
    expect(labels('with c as (select 1) pivot |', 'keyword')).toEqual([])
  })

  it("suggests the pivoted table's columns after ON and USING, in aggregates and in GROUP BY", () => {
    expect(labels('pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using sum(|)', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders on status using sum(total) group by |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('unpivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('create table p as pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
  })

  it("suggests the columns after the pivoted table's alias", () => {
    expect(labels('pivot orders o on o.|', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('pivot orders as o on status using sum(o.|)', 'column')).toEqual(['id', 'status', 'total'])
  })

  it('reads the pivoted table after a WITH list', () => {
    expect(labels('with c as (select 1) pivot orders on |', 'column')).toEqual(['id', 'status', 'total'])
  })

  it('does not take the PIVOT of a FROM clause for a table position', () => {
    // Not a table position: the columns of the table in FROM come first, as anywhere else.
    expect(labels('from orders pivot |', 'column')).toEqual(['id', 'status', 'total'])
    expect(labels('from orders pivot |', 'function').some((name) => name === 'read_csv')).toBe(false)
    expect(labels('from orders pivot (sum(|) for status in (1))', 'column')).toEqual(['id', 'status', 'total'])
  })
})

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
    expect(labels('delete from orders using customers, |', 'keyword')).toEqual(['LATERAL'])
    expect(labels('select * from orders, |', 'keyword')).toEqual(['LATERAL'])
  })
})

describe('PIVOT as a column alias', () => {
  it('is no PIVOT statement after AS in a select list', () => {
    // The same as after any other alias: no table position, so no schemas or table functions first.
    expect(at('select id as pivot |').slice(0, 20)).toEqual(at('select id as other |').slice(0, 20))
  })

  it('still is after the AS of CREATE ... AS', () => {
    expect(labels('create table p as pivot |')).toContain('orders')
  })
})
