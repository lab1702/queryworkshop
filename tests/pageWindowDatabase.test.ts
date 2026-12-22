// @vitest-environment happy-dom
// The database a query window is in is known by its file as well as its name, which another file may have by now.
import { afterEach, describe, expect, it } from 'vitest'
import type { ResultSource } from '../src/shared/protocol'
import { attached, listed, pathOf, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

describe("the file of a query window's database", () => {
  const other = 'D:\\other\\shop.duckdb'
  const run = async (app: StartedPage): Promise<ReturnType<StartedPage['runs']>[number]> => {
    await app.command('execute')
    return app.runs().at(-1)!
  }

  it('is the one it had when the window was made for it, whatever has its name now', async () => {
    const app = await startPage()
    await app.catalog('shop')
    await app.explorer('shop', 'New Query')
    await app.catalog(listed('shop', other))
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    // Refused by the engine, the run leaves the window where it was: the next one is refused as well.
    await app.end({ status: 'error', file: undefined })
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    await app.end({ status: 'error' })
    // A window made from it is in the same database, and one made for the name now in the other.
    await app.command('newQuery')
    expect(await run(app)).toMatchObject({ database: 'shop', file: pathOf('shop') })
    await app.explorer('shop', 'New Query')
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
  })

  it('is the one the engine says a run left the window in, or a connection kept over a reload', async () => {
    const app = await startPage()
    await app.say({ type: 'tabDatabases', databases: [{ tabId: app.active(), database: 'shop', file: other }] })
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
    await app.end({ database: 'sales', file: pathOf('sales') })
    expect(await run(app)).toMatchObject({ database: 'sales', file: pathOf('sales') })
    // Not known, it is not taken for that of the database before it.
    await app.end({ database: 'lake', file: undefined })
    expect(await run(app)).toMatchObject({ database: 'lake', file: undefined })
  })

  it('is the one picked in the dropdown or opened for the window, and none once it is detached', async () => {
    const app = await startPage({ main: { chooseDatabase: async () => other } })
    await app.catalog('sales')
    await app.pick('sales')
    await app.answer('useDatabase', 'sales')
    expect(await run(app)).toMatchObject({ database: 'sales', file: pathOf('sales') })
    await app.end()
    // Also before the catalog has the file that was opened.
    await app.command('openDatabase')
    await app.answer('attach', attached('shop', other))
    await app.answer('useDatabase', 'shop')
    expect(await run(app)).toMatchObject({ database: 'shop', file: other })
    await app.end()
    await app.catalog('sales', listed('shop', other))
    await app.explorer('shop', 'Detach (Release File)')
    await app.answer('detach', undefined)
    expect(await run(app)).toMatchObject({ database: 'memory', file: null })
  })

  it('is sent with a result saved as Parquet', async () => {
    const app = await startPage({ main: { startExport: async () => ({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' }) } })
    const { runId, tabId } = await run(app)
    const source = { sql: 'select 1' } as ResultSource
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [], source })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 1, truncated: false })
    await app.end({ database: 'shop', file: other })
    await app.command('saveResults')
    expect(app.sent.find((each) => each.type === 'exportParquet')).toMatchObject({ database: 'shop', file: other })
  })

  it('is kept for the next launch when it is a path, and not what another kind of database was connected with', async () => {
    const app = await startPage()
    for (const [file, keeps] of [
      [other, other],
      ['\\\\server\\share\\shop.duckdb', '\\\\server\\share\\shop.duckdb'],
      ['/home/me/shop.duckdb', '/home/me/shop.duckdb'],
      [null, null],
      ['host=db user=me password=secret', undefined],
      ['https://example.com/shop.duckdb?key=secret', undefined]
    ] as const) {
      await run(app)
      await app.end({ database: 'shop', file })
      expect(JSON.parse(app.kept.get('queryworkshop.tabs')!).tabs[0].databaseFile).toBe(keeps)
    }
  })

  it('comes back at the next launch, or from the remembered databases after a version that did not keep it', async () => {
    const remembered = (...paths: string[]): string => JSON.stringify(paths.map((path) => ({ name: 'Shop', path, readOnly: false })))
    const saved = (more: object = {}): string =>
      JSON.stringify({ tabs: [{ id: 'w', title: 'w', database: 'shop', ...more }], activeId: 'w', nextNumber: 2 })
    for (const [tabs, databases, file] of [
      [saved({ databaseFile: other }), remembered(pathOf('shop')), other],
      [saved({ databaseFile: null }), remembered(pathOf('shop')), null],
      [saved(), remembered(pathOf('shop')), pathOf('shop')],
      // Two of the name, or none: which file the window meant is not known, and nothing is refused for it.
      [saved(), remembered(pathOf('shop'), other), undefined],
      [saved(), remembered(), undefined]
    ] as const) {
      const app = await startPage({ stored: { 'queryworkshop.tabs': tabs, 'queryworkshop.databases': databases } })
      expect(await run(app)).toMatchObject({ database: 'shop', file })
    }
  })
})
