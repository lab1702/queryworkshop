// @vitest-environment happy-dom
// Detaching a database that query windows are in, and saving the one in memory to a file, from the menus of Object Explorer.
import { join } from 'node:path'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attached, listed, pathOf, startPage, stopPage } from './helpers/page'
import type { Options, StartedPage } from './helpers/page'

afterEach(stopPage)

describe('Detach', () => {
  /** A page with two query windows, the first in shop and the second, in front, in memory. */
  async function withShop(options?: Options): Promise<StartedPage> {
    const app = await startPage(options)
    await app.catalog('shop')
    await app.pick('shop')
    await app.answer('useDatabase', 'shop')
    await app.command('newQuery')
    await app.pick('memory')
    await app.answer('useDatabase', 'memory')
    return app
  }

  it('leaves the query windows in the database, and says how many there are', async () => {
    const app = await withShop()
    await app.explorer('shop', 'Detach (Release File)')
    await app.answer('detach', null)
    await app.catalog()
    expect(Object.values(app.databases())).toEqual(['shop', 'memory'])
    expect(app.notice()).toEqual({
      text: 'Detached "shop". Its file is released. 1 query window is still in it and runs nothing until you open it again or pick another database there.',
      error: false
    })
    // What is run there goes out as for that database, which the engine then refuses, and the box says which it is.
    await app.goTo(app.tabs()[0].id)
    expect(app.box().value).toBe('shop')
    await app.command('execute')
    expect(app.runs().at(-1)).toMatchObject({ database: 'shop', file: pathOf('shop') })
  })

  it('says no more where no window is in it', async () => {
    const app = await withShop()
    await app.catalog('shop', 'other')
    await app.explorer('other', 'Detach (Release File)')
    await app.answer('detach', null)
    expect(app.notice()).toEqual({ text: 'Detached "other". Its file is released.', error: false })
  })

  it('names the query windows whose transactions are in the way, also where the page has not heard of them', async () => {
    const app = await withShop()
    const [first, second] = app.tabs().map(({ id }) => id)
    const refuse = async (transactions: string[]): Promise<string> => {
      const { requestId } = app.sent.findLast(({ type }) => type === 'detach') as { requestId: string }
      await app.say({ type: 'reply', requestId, ok: false, error: 'A query window has one.', transactions })
      return app.notice()!.text
    }
    await app.explorer('shop', 'Detach (Release File)')
    expect(await refuse([second])).toBe(
      'Could not detach "shop": SQLQuery2.sql has an open transaction. Commit it or roll it back before detaching "shop".'
    )
    await app.explorer('shop', 'Detach (Release File)')
    expect(await refuse([second, first])).toBe(
      'Could not detach "shop": SQLQuery1.sql and SQLQuery2.sql have open transactions. Commit them or roll them back before detaching "shop".'
    )
    await app.explorer('shop', 'Reopen Read-Only')
    const { requestId } = app.sent.findLast(({ type }) => type === 'setReadOnly') as { requestId: string }
    await app.say({ type: 'reply', requestId, ok: false, error: 'A query window has one.', untouched: true, transactions: [first] })
    expect(app.notice()?.text).toBe(
      'Could not reopen "shop": SQLQuery1.sql has an open transaction. Commit it or roll it back before reopening "shop".'
    )
  })

  it('does not have the database opened at the next launch', async () => {
    const app = await withShop()
    expect(app.kept.get('queryworkshop.databases')).toContain('shop')
    await app.explorer('shop', 'Detach (Release File)')
    await app.answer('detach', null)
    await app.catalog()
    expect(app.kept.get('queryworkshop.databases')).not.toContain('shop')
  })

  it('has the file open under the name the windows have it by when it is opened again', async () => {
    const path = pathOf('goods')
    const app = await startPage({ main: { chooseDatabase: async () => path } })
    await app.catalog(listed('shop', path))
    await app.pick('shop')
    await app.answer('useDatabase', 'shop')
    await app.explorer('shop', 'Detach (Release File)')
    await app.answer('detach', null)
    await app.catalog()
    await app.command('openDatabase')
    expect(app.sent.findLast(({ type }) => type === 'attach')).toMatchObject({ path, unavailable: [{ name: 'shop', path }] })
  })

  // Given twice, the name would be kept from the very file it is for.
  it('names a file once that is also listed as not available', async () => {
    const path = pathOf('shop')
    const tab = { id: 'kept', title: 'kept.sql', database: 'shop', databaseFile: path }
    const app = await startPage({
      main: { chooseDatabase: async () => path },
      stored: {
        'queryworkshop.databases': JSON.stringify([{ name: 'shop', path, readOnly: false }]),
        'queryworkshop.tabs': JSON.stringify({ tabs: [tab], activeId: 'kept', nextNumber: 2 })
      }
    })
    await app.answer('attach', 'IO Error: gone', false)
    await app.command('openDatabase')
    expect(app.sent.findLast(({ type }) => type === 'attach')).toMatchObject({ unavailable: [{ name: 'shop', path }] })
  })
})

describe('Detach of a database in memory', () => {
  const scratch = (tables: number): ReturnType<typeof listed> => ({
    ...listed('scratch', ''),
    path: null,
    objects: Array.from({ length: tables }, (_each, index) => ({ kind: 'table', schema: 'main', name: `t${index}`, columns: [] }))
  })

  it('asks first where it has tables, which are lost with it', async () => {
    const confirmDetach = vi.fn(async () => false)
    const app = await startPage({ main: { confirmDetach } })
    await app.catalog(scratch(2))
    await app.explorer('scratch', 'Detach')
    expect(confirmDetach.mock.calls).toEqual([['scratch', 2]])
    expect(app.sent.filter(({ type }) => type === 'detach')).toEqual([])
    confirmDetach.mockResolvedValue(true)
    await app.explorer('scratch', 'Detach')
    await app.answer('detach', null)
    // It has no file to be released.
    expect(app.notice()).toEqual({ text: 'Detached "scratch".', error: false })
  })

  it('does not ask where it has none, and says that the windows in it need another database', async () => {
    const confirmDetach = vi.fn(async () => false)
    const app = await startPage({ main: { confirmDetach } })
    await app.catalog(scratch(0))
    await app.pick('scratch')
    await app.answer('useDatabase', 'scratch')
    await app.explorer('scratch', 'Detach')
    await app.answer('detach', null)
    expect(confirmDetach).not.toHaveBeenCalled()
    expect(app.notice()?.text).toBe('Detached "scratch". 1 query window is still in it and runs nothing until you pick another database there.')
  })
})

describe('Refresh', () => {
  it('says whose changes are not shown for not being committed', async () => {
    const app = await startPage({ transactions: [] })
    await app.explorer('memory', 'Refresh')
    await app.answer('refreshCatalog', null)
    expect(app.notice()).toEqual({ text: 'Object Explorer refreshed.', error: false })
    await app.command('execute')
    await app.end({ transaction: true })
    await app.explorer('memory', 'Refresh')
    await app.answer('refreshCatalog', null)
    expect(app.notice()?.text).toBe('Object Explorer refreshed. What SQLQuery1.sql has not committed is not shown.')
  })
})

describe('the database box', () => {
  it('has the file of the database in its tooltip, and says where the database is not available', async () => {
    const app = await startPage()
    const box = (): HTMLSelectElement => app.one<HTMLSelectElement>('.database-box')
    const says = (): string => box().selectedOptions[0].textContent!
    expect(box().title).toBe('Current database of this query window: memory, in memory (Ctrl+U)')
    await app.catalog('shop')
    await app.pick('shop')
    await app.answer('useDatabase', 'shop')
    expect([says(), box().title]).toEqual(['shop', `Current database of this query window: ${pathOf('shop')} (Ctrl+U)`])
    await app.explorer('shop', 'Detach (Release File)')
    await app.answer('detach', null)
    await app.catalog()
    expect(says()).toBe('shop (not available)')
    expect(box().title).toContain('"shop" is not available.')
    expect(app.items()).toContain('shop (not available)')
    // Its value is the name still, and it is as it was once the file is open again.
    expect(app.box().value).toBe('shop')
    await app.catalog('shop')
    expect(says()).toBe('shop')
    expect(app.items()).toContain('shop')
  })

  it('does not say so while the files of the last session are still being opened', async () => {
    const path = pathOf('shop')
    const tab = { id: 'kept', title: 'kept.sql', database: 'shop', databaseFile: path }
    const app = await startPage({
      stored: {
        'queryworkshop.databases': JSON.stringify([{ name: 'shop', path, readOnly: false }]),
        'queryworkshop.tabs': JSON.stringify({ tabs: [tab], activeId: 'kept', nextNumber: 2 })
      }
    })
    const says = (): string => app.one<HTMLSelectElement>('.database-box').selectedOptions[0].textContent!
    expect(says()).toBe('shop')
    await app.answer('attach', 'IO Error: gone', false)
    expect(says()).toBe('shop (not available)')
  })
})

describe('Save to Database File', () => {
  const path = pathOf('saved')
  async function saving(): Promise<StartedPage> {
    const asked: string[] = []
    const app = await startPage({
      main: {
        chooseMemoryFile: async (name) => {
          asked.push(name)
          return path
        }
      }
    })
    await app.command('newQuery')
    await app.explorer('memory', 'Save to Database File…')
    expect(asked).toEqual(['memory'])
    await app.catalog('saved')
    await app.answer('attach', attached('saved'))
    expect(app.runs().at(-1)).toMatchObject({ database: 'saved', sql: expect.stringContaining('COPY FROM DATABASE "memory" TO "saved";') })
    return app
  }

  it('says what is where once it is done', async () => {
    const app = await saving()
    expect(app.notice()).toBeNull()
    await app.end()
    expect(app.sent.at(-1)).toMatchObject({ type: 'copyTriggers', from: 'memory', to: 'saved' })
    await app.answer('copyTriggers', [])
    expect(app.notice()).toEqual({
      text: 'Saved memory to "saved.duckdb". The new query window is in the file; 2 others are still in memory.',
      detail: path,
      error: false
    })
  })

  it('tells two query windows of one name apart where what they changed is not committed', async () => {
    const window = (id: string, folder: string) => ({ id, title: 'load.sql', database: 'memory', previewOf: join(pathOf(folder), 'load.sql') })
    const app = await startPage({
      stored: { 'queryworkshop.tabs': JSON.stringify({ tabs: [window('one', 'a'), window('two', 'b')], activeId: 'one', nextNumber: 1 }) },
      transactions: ['one', 'two'],
      main: { chooseMemoryFile: async () => path }
    })
    await app.explorer('memory', 'Save to Database File…')
    await app.catalog('saved')
    await app.answer('attach', attached('saved'))
    const { sql } = app.runs().at(-1)!
    const [, names] = /open transaction of (.*)\.\n/.exec(sql)!
    expect(names).toMatch(/^load\.sql.+, load\.sql.+$/)
    expect(new Set(names.split(', ')).size).toBe(2)
  })

  it('says which triggers could not be made again in the file, and why', async () => {
    const app = await saving()
    await app.end()
    const why = 'Catalog Error: Table with name gone does not exist!'
    await app.answer('copyTriggers', [{ name: 'on_insert', table: 'main.orders', why }])
    expect(app.notice()).toEqual({
      text: 'Saved memory to "saved.duckdb", but not the trigger on_insert on main.orders. The new query window is in the file; 2 others are still in memory.',
      detail: `${path}\nTrigger on_insert on main.orders: ${why}`,
      error: true
    })
  })

  it('says so where none of the triggers could be made', async () => {
    const app = await saving()
    await app.end()
    await app.answer('copyTriggers', 'IO Error: disk full', false)
    expect(app.notice()).toMatchObject({ text: expect.stringContaining('"saved.duckdb", but not its triggers.'), error: true })
  })

  /** Longer than the status bar says news that is only for a moment. */
  const aWhile = (): void => act(() => void vi.advanceTimersByTime(10_000))

  it('goes on saying so, and not only for a moment', async () => {
    const app = await saving()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.end()
    await app.answer('copyTriggers', [])
    aWhile()
    expect(app.notice()?.text).toContain('Saved memory to "saved.duckdb".')
  })

  it('does not say so over what the window gone to meanwhile is running', async () => {
    const app = await saving()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const copying = app.runs().at(-1)!
    await app.goTo(app.tabs()[0].id)
    await app.command('execute')
    await app.say({ type: 'runEnd', tabId: copying.tabId, runId: copying.runId, status: 'ok', elapsedMs: 1, database: 'saved', file: path })
    await app.answer('copyTriggers', [])
    // Only for a moment, as any news that is not to stay.
    expect(app.notice()?.text).toContain('Saved memory to "saved.duckdb".')
    aWhile()
    expect(app.notice()).toBeNull()
    await app.end()
  })

  it('goes home with the window whose copy failed, as the file is deleted again', async () => {
    const app = await saving()
    await app.end({ status: 'error' })
    await app.answer('detach', null)
    expect(Object.values(app.databases())).toEqual(['memory', 'memory', 'memory'])
    expect(app.notice()).toMatchObject({ text: expect.stringContaining('Nothing was saved to "saved.duckdb"'), error: true })
  })
})

describe('Open Containing Folder', () => {
  it('says so where the folder of a database is not there', async () => {
    const showInFolder = vi.fn(async () => {
      throw new Error('The folder is not there.')
    })
    const app = await startPage({ main: { showInFolder } })
    await app.catalog('shop')
    await app.explorer('shop', 'Open Containing Folder')
    expect(showInFolder).toHaveBeenCalledWith(pathOf('shop'))
    await vi.waitFor(() => expect(app.notice()?.text).toBe('Could not open the folder of "shop.duckdb": The folder is not there.'))
  })
})
