// @vitest-environment happy-dom
// The schema and the temporary tables of a query window: said in the status bar, and gone by in the names that
// Object Explorer copies and in what the editor suggests.
import { afterEach, describe, expect, it } from 'vitest'
import type { CatalogObject } from '../src/shared/protocol'
import { listed, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const table = (schema: string, name: string): CatalogObject => ({ kind: 'table', schema, name, columns: [] })
const shop = { ...listed('shop'), objects: [table('main', 'orders'), table('sales', 'orders')] }
const vocabulary = {
  type: 'vocabulary' as const,
  keywords: [{ name: 'select', reserved: true }],
  functions: [],
  types: [],
  help: [],
  settings: [],
  pragmas: []
}

/** A page whose window has run a script that left it as `place` says, with the database shop open. */
async function pageAfter(place: { database: string; schema?: string; temporary?: CatalogObject[] }): Promise<StartedPage> {
  const app = await startPage()
  await app.say(vocabulary)
  await app.catalog(shop)
  await app.command('execute')
  await app.end(place)
  return app
}

const said = (app: StartedPage): { text: string | null; title: string | null } => {
  const item = app.one('.status-item.is-database')
  return { text: item.textContent, title: item.getAttribute('title') }
}
/** What Copy Name on the table gives. */
const copied = async (app: StartedPage, label: string): Promise<unknown> => {
  await app.explorer(label, 'Copy Name')
  return (app.api.copyText as unknown as { mock: { lastCall?: unknown[] } }).mock.lastCall?.[0]
}

describe('the schema of a query window', () => {
  it('is in the status bar where it is not main, and in the names that are copied', async () => {
    const app = await pageAfter({ database: 'shop' })
    expect(said(app)).toEqual({ text: 'shop', title: 'Current database of this query window: shop' })
    expect(await copied(app, 'main.orders')).toBe('orders')
    await app.command('execute')
    await app.end({ database: 'shop', schema: 'sales' })
    expect(said(app)).toEqual({ text: 'shop.sales', title: 'Current database of this query window: shop, in its schema sales' })
    expect(await copied(app, 'main.orders')).toBe('main.orders')
    expect(await copied(app, 'sales.orders')).toBe('sales.orders')
    expect(app.editor.props()).toMatchObject({ database: 'shop', schema: 'sales' })
  })

  it('is its own: a new window starts in main, as the engine starts its connection', async () => {
    const app = await pageAfter({ database: 'shop', schema: 'sales' })
    const first = app.active()
    await app.command('newQuery')
    expect(said(app).text).toBe('shop')
    expect(await copied(app, 'main.orders')).toBe('orders')
    await app.goTo(first)
    expect(said(app).text).toBe('shop.sales')
  })

  it('is main in a database picked in the dropdown, and what the engine says where the window was in it already', async () => {
    const app = await pageAfter({ database: 'shop', schema: 'sales' })
    const tabId = app.active()
    await app.pick('memory')
    await app.answer('useDatabase', 'memory')
    expect(said(app).text).toBe('memory')
    await app.pick('shop')
    await app.answer('useDatabase', 'shop')
    expect(said(app).text).toBe('shop')
    await app.say({ type: 'tabSchema', tabId, database: 'shop', schema: 'sales' })
    expect(said(app).text).toBe('shop.sales')
    // Said of a database the window has left since.
    await app.say({ type: 'tabSchema', tabId, database: 'memory' })
    expect(said(app).text).toBe('shop.sales')
  })

  it('is told to a page that comes back to its windows, and is main again once the engine has stopped', async () => {
    const app = await startPage()
    await app.say({ type: 'tabDatabases', databases: [{ tabId: app.active(), database: 'shop', schema: 'sales', temporary: [table('main', 'big')] }] })
    expect(said(app).text).toBe('shop.sales')
    expect(app.editor.props().temporary).toHaveLength(1)
    await app.say({ type: 'fatal', text: 'The engine stopped.' })
    expect(said(app).text).toBe('shop')
    expect(app.editor.props().temporary).toBeUndefined()
  })

  it('is not kept for the next launch, where the window starts in main', async () => {
    const app = await pageAfter({ database: 'shop', schema: 'sales' })
    const stored = Object.fromEntries(app.kept)
    stopPage()
    const again = await startPage({ stored })
    expect(said(again).text).toBe('shop')
  })
})

describe('the temporary tables of a query window', () => {
  it('are given to the editor for that window alone, and are not in Object Explorer', async () => {
    const temporary = [table('main', 'big')]
    const app = await pageAfter({ database: 'shop', temporary })
    expect(app.editor.props().temporary).toEqual(temporary)
    expect(app.host.querySelector('.explorer-tree')!.textContent).not.toContain('big')
    await app.command('newQuery')
    expect(app.editor.props().temporary).toBeUndefined()
  })

  it('have a table of the same name in main copied with its database, by which DuckDB finds that one', async () => {
    const app = await pageAfter({ database: 'shop', temporary: [table('main', 'ORDERS')] })
    expect(await copied(app, 'main.orders')).toBe('shop.main.orders')
    expect(await copied(app, 'sales.orders')).toBe('sales.orders')
    await app.command('execute')
    await app.end({ database: 'shop' })
    expect(await copied(app, 'main.orders')).toBe('orders')
  })
})

describe('the columns of the files a query window has read', () => {
  const id = { name: 'id', type: 'BIGINT', nullable: true }
  const files = (names: string[]) => Object.fromEntries(names.map((name) => [`'${name}'`, [id]]))

  it('are for the editor to suggest in that window alone, those of earlier runs too', async () => {
    const app = await pageAfter({ database: 'shop' })
    const tabId = app.active()
    expect(app.editor.props().files).toBeUndefined()
    await app.say({ type: 'fileColumns', tabId, files: files(['a.csv']) })
    await app.say({ type: 'fileColumns', tabId, files: files(['b.csv']) })
    expect(app.editor.props().files).toEqual(files(['a.csv', 'b.csv']))
    await app.command('newQuery')
    expect(app.editor.props().files).toBeUndefined()
  })

  it('are kept of the files read last, once there are very many', async () => {
    const app = await pageAfter({ database: 'shop' })
    const tabId = app.active()
    const many = Array.from({ length: 200 }, (_, i) => `${i}.csv`)
    await app.say({ type: 'fileColumns', tabId, files: files(many) })
    await app.say({ type: 'fileColumns', tabId, files: files(['new.csv']) })
    const kept = Object.keys(app.editor.props().files ?? {})
    expect(kept).toHaveLength(200)
    expect(kept).toContain("'new.csv'")
    expect(kept).not.toContain("'0.csv'")
  })
})
