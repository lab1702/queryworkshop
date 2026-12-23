/** Completion and hovers in a query that reads a file, once its columns are known. */
import { describe, expect, it } from 'vitest'
import { complete, lex } from '../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../src/shared/completion'
import type { FileColumns } from '../src/shared/fileSources'
import { fileSourceAt } from '../src/shared/fileSources'
import { nameHelp } from '../src/shared/sqlHelp'
import { completionOver } from './helpers/completionOver'
import { afterTab } from './helpers/firstChoice'

const { opened } = completionOver(`
  create table customers(customer_id integer, city varchar);
  create table "people.csv"(z integer);
`)
const column = (name: string, type = 'BIGINT'): FileColumns[string][number] => ({ name, type, nullable: true })
const FILES: FileColumns = {
  "'data/orders.csv'": [column('order_id'), column('customer_id'), column('Ship Date', 'DATE'), column('info', 'STRUCT(a BIGINT)')],
  "read_csv( 'data/orders.csv' , header = true )": [column('from_reader')],
  "'people.csv'": [column('never')]
}
const context = (): CompletionContext => ({ ...opened().context, files: FILES })

const items = (sql: string, kind: CompletionItem['kind'] = 'column'): string[] =>
  complete(sql.replace('|', ''), sql.indexOf('|'), context())
    .items.filter((item) => item.kind === kind)
    .map(({ label }) => label)

describe('the columns of a file that has been read', () => {
  const orders = ['order_id', 'customer_id', 'Ship Date', 'info']

  it.each([
    ["select | from 'data/orders.csv'", orders],
    ["select o.| from 'data/orders.csv' o", orders],
    ["select orders.| from 'data/orders.csv'", orders],
    ['select | from "data/orders.csv"', orders],
    ["select o.info.| from 'data/orders.csv' o", ['a']],
    ["with x as (select * from 'data/orders.csv') select x.| from x", orders],
    ["select | from READ_CSV('data/orders.csv', /* first line */ HEADER := true)", ['from_reader']],
    ["select r.| from system.main.read_csv('data/orders.csv', header=true) r", ['from_reader']],
    ["select r.| from read_csv('data/orders.csv') r", []]
  ])('are offered where the same is written: %s', (sql, wanted) => expect(items(sql)).toEqual(wanted))

  it('are written with their file where a table of the query has them as well', () => {
    expect(afterTab("select cust| from 'data/orders.csv' join customers on true", context())).toBe(
      "select customers.customer_id from 'data/orders.csv' join customers on true"
    )
    expect(items("select | from 'data/orders.csv' join customers on true")).toContain('orders.customer_id')
  })

  it('give way to those of a table or a query of that name', () => {
    expect(items("select | from 'people.csv'")).toEqual(['z'])
    expect(items(`with "data/orders.csv" as (select 1 as mine) select | from 'data/orders.csv'`)).toEqual(['mine'])
  })

  it('are none of a file that is not known', () => {
    expect(items("select o.| from 'data/other.csv' o")).toEqual([])
  })

  it('are told when the mouse rests on them', () => {
    const hover = (sql: string): string | undefined => nameHelp(sql.replace('|', ''), sql.indexOf('|'), context())?.text.replaceAll('\\', '')
    expect(hover("select o.|order_id from 'data/orders.csv' o")).toContain('order_id BIGINT')
    expect(hover("select |order_id from 'data/orders.csv' o")).toContain('Column of orders.csv')
    expect(hover("select |o.order_id from 'data/orders.csv' o")).toContain('Alias of the file orders.csv')
  })
})

describe('a file by how it is written', () => {
  const sql = (text: string): string | null => fileSourceAt(lex(text, -1).tokens, 0)?.sql ?? null

  it('is the same whatever the blanks, the letter case and the sign between an option and its value', () => {
    const wanted = sql("read_csv('a.csv', header = true)")
    expect(wanted).not.toBeNull()
    for (const text of ["READ_CSV ( 'a.csv',header=TRUE)", "read_csv('a.csv', header := true)", "read_csv('a.csv', header => true)", "system.main.read_csv('a.csv', HEADER = true)"]) {
      expect(sql(text), text).toBe(wanted)
    }
    expect(sql("read_csv('A.csv', header = true)")).not.toBe(wanted)
    expect(sql("read_csv('a.csv', header = false)")).not.toBe(wanted)
  })

  it('has the name DuckDB gives it as a table', () => {
    const name = (text: string): string | null | undefined => fileSourceAt(lex(text, -1).tokens, 0)?.name
    expect([name("'data/orders.csv'"), name("'a.b.csv'"), name("'data/*.csv'"), name("read_csv('a.csv')")]).toEqual(['orders', 'a', null, 'read_csv'])
  })
})
