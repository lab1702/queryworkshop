// What the box above Object Explorer finds: names as SQL has them, columns by their table, and databases by their own names.
import { describe, expect, it } from 'vitest'
import { MOST_LISTED, countFound, databaseIsNamed, objectFinder } from '../src/renderer/src/objectFilter'
import type { FoundDatabase } from '../src/renderer/src/objectFilter'
import type { CatalogDatabase, CatalogObject } from '../src/shared/protocol'

const table = (name: string, columns: string[] = ['id'], schema = 'main', indexes: string[] = []): CatalogObject => ({
  kind: 'table',
  schema,
  name,
  columns: columns.map((column) => ({ name: column, type: 'INTEGER', nullable: true })),
  indexes: indexes.map((index) => ({ name: index, unique: false, on: [] }))
})
const database = (name: string, objects: CatalogObject[], more: Partial<CatalogDatabase> = {}): CatalogDatabase => ({
  name,
  path: `C:/data/${name}.duckdb`,
  readOnly: false,
  objects,
  macros: [],
  ...more
})
const catalog = [
  database('memory', [table('people'), table('orders_old')]),
  database(
    'warehouse',
    [
      table('orders', ['id', 'amount', 'note'], 'sales', ['by_amount']),
      table('Order Details', ['amount', 'Unit Price']),
      table('say "hi"'),
      { ...table('stock', ['amount']), triggers: [{ name: 'on_low', when: 'AFTER UPDATE', sql: '' }] }
    ],
    {
      macros: [{ schema: 'sales', name: 'vat', table: false, overloads: [[]] }],
      sequences: [{ schema: 'sales', name: 'numbers', start: '1', increment: '1' }],
      types: [{ schema: 'sales', name: 'mood', definition: "ENUM('ok')" }],
      schemas: ['sales', 'fresh']
    }
  ),
  database('small', [])
]
const find = objectFinder(catalog)
/** What was found, one line to each thing, with the columns, indexes and triggers a table was found by. */
const found = (text: string): string[] =>
  find(text).flatMap((each: FoundDatabase) => [
    ...(each.named ? [`${each.database.name}!`] : []),
    ...[...each.tables.listed.slice(0, each.tables.matched)].map(({ object, columns, indexes, triggers }) =>
      [object.name, ...[...(columns ?? []), ...(indexes ?? []), ...(triggers ?? [])].map(({ name }) => name)].join(' ')
    ),
    ...each.macros.listed.slice(0, each.macros.matched).map(({ name }) => name),
    ...each.sequences.listed.slice(0, each.sequences.matched).map(({ name }) => name),
    ...each.types.listed.slice(0, each.types.matched).map(({ name }) => name),
    ...each.schemas.listed.slice(0, each.schemas.matched)
  ])

describe('a name as SQL has it', () => {
  it('is found with its quotes, also while it is being typed', () => {
    for (const text of ['Order Details', '"Order Details"', '"order det', 'main."Order Details"', '"warehouse"."main"."Order Details"', 'warehouse."Order Details"']) {
      expect(found(text), text).toEqual(['Order Details'])
    }
  })

  it('is found by a quote that is in it, as it is or doubled', () => {
    for (const text of ['"', 'say "hi"', '"say ""hi"""']) expect(found(text), text).toEqual(['say "hi"'])
  })

  it('is found with its database and schema, for whatever there is with a name', () => {
    expect(found('warehouse.sales.orders')).toEqual(['orders'])
    expect(found('WAREHOUSE.sales.vat')).toEqual(['vat'])
    expect(found('warehouse.sales.numbers')).toEqual(['numbers'])
    expect(found('sales.mood')).toEqual(['mood'])
    expect(found('ON_LOW')).toEqual(['stock on_low'])
    expect(found('warehouse.fresh')).toEqual(['fresh'])
    expect(found('warehouse.sales.by_amount')).toEqual(['orders by_amount'])
    expect(found('sales.by_am')).toEqual(['orders by_amount'])
    // In main, which SQL leaves out.
    expect(found('memory.people')).toEqual(['people'])
    expect(found('warehouse.orders')).toEqual([])
    expect(found('memory.sales.orders')).toEqual([])
  })

  it('does not take a space for "and"', () => {
    expect(found('orders amount')).toEqual([])
  })
})

describe('a column with its table', () => {
  it('is found by the whole name of the table and the start of the column', () => {
    expect(found('orders.am')).toEqual(['orders amount'])
    expect(found('sales.orders.amount')).toEqual(['orders amount'])
    expect(found('warehouse.sales."orders".amount')).toEqual(['orders amount'])
    expect(found('"Order Details"."Unit Price"')).toEqual(['Order Details Unit Price'])
    expect(found('orders.')).toEqual(['orders id amount note'])
    expect(found('rders.am')).toEqual([])
    expect(found('orders.mount')).toEqual([])
  })
})

describe('a database', () => {
  it('is found by its own name, with all that is in it', () => {
    const [only, ...others] = find('warehouse')
    expect(others).toEqual([])
    expect(only).toMatchObject({ named: true, whole: true, startsClosed: false })
    expect(countFound(only)).toBe(1)
    expect(only.tables).toMatchObject({ count: 4, matched: 0 })
    expect(only.schemas.listed).toEqual(['sales', 'fresh'])
    expect(find('"small"')).toMatchObject([{ named: true, whole: true, startsClosed: false }])
    expect(find('small.')).toMatchObject([{ named: true, whole: true, startsClosed: false }])
  })

  it('takes one row where a part of its name is typed that nothing in it has', () => {
    expect(find('wareh')).toMatchObject([{ named: true, whole: true, startsClosed: true }])
  })

  it('does not bury what is found in it, where that has the text too', () => {
    // "or" is in memory, which has a table with it as well.
    const [memory] = find('or')
    expect(memory).toMatchObject({ named: true, whole: false })
    expect(memory.tables.listed.map(({ object }) => object.name)).toEqual(['orders_old'])
    expect(countFound(memory)).toBe(2)
    // Its whole name is only meant for it: what else has it comes first, and then the rest.
    const [named] = objectFinder([database('shop', [table('a'), table('shop_items'), table('b', ['shop_id'])])])('shop')
    expect(named).toMatchObject({ named: true, whole: true, startsClosed: false })
    expect(named.tables.matched).toBe(2)
    expect(named.tables.listed.map(({ object, columns }) => [object.name, columns?.length ?? null])).toEqual([
      ['shop_items', null],
      ['b', 1],
      ['a', null]
    ])
  })

  it('that could not be read is left open, for the reason to be seen', () => {
    const [locked] = objectFinder([database('locked', [], { problem: 'in use' })])('lock')
    expect(locked).toMatchObject({ named: true, startsClosed: false })
  })

  it('is known by its name alone where it could not be opened', () => {
    expect(['gone', 'ON', '"gone"', 'gone.', 'go ne'].map((text) => databaseIsNamed('Gone', text))).toEqual([true, true, true, true, false])
  })
})

describe('thousands of tables', () => {
  const many = Array.from({ length: 20_000 }, (_each, index) => table(`t${index}`, ['id', 'order_id', 'amount', 'note'], `s${index % 7}`))
  const findMany = objectFinder([database('big', many)])

  it('are listed no further than there is room for, also in a database found by its name', () => {
    const [big] = findMany('big')
    expect(big.tables.count).toBe(20_000)
    expect(big.tables.listed).toHaveLength(MOST_LISTED)
    const [ordered] = findMany('order_id')
    expect(ordered.tables).toMatchObject({ count: 20_000, matched: 20_000 })
    expect(ordered.tables.listed.length).toBeLessThanOrEqual(MOST_LISTED)
    expect(findMany('big.s3.t10.am')[0].tables).toMatchObject({ count: 1 })
  })
})
