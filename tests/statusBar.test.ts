// @vitest-environment happy-dom
// What the status bar says beside the run: a problem in full, what it has no room for, an open transaction, a
// refresh, and how the engine ended and what was lost with it.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Notice } from '../src/renderer/src/state/model'
import type { CatalogDatabase, EngineEvent, ResultSource } from '../src/shared/protocol'
import { listed, pathOf, settle, startPage, stopPage } from './helpers/page'
import type { ShownNotice, StartedPage } from './helpers/page'

afterEach(stopPage)

const PATH = 'C:\\Users\\anna\\Documents\\Reports\\sales.duckdb'

describe('a problem with more to say than the bar has room for', () => {
  const failing = async (): Promise<StartedPage> => {
    const app = await startPage({ main: { chooseDatabase: async () => PATH } })
    await app.command('openDatabase')
    await app.answer('attach', `IO Error: Cannot open file "${PATH}": Access is denied.\nSecond line.`, false)
    return app
  }
  const whole =
    'Could not open "sales.duckdb": Access is denied.\n\n' +
    `${PATH}\nIO Error: Cannot open file "${PATH}": Access is denied.\nSecond line.`

  it('says why first, and opens a panel with all of it, which can be copied', async () => {
    const app = await failing()
    expect(app.status()).toBe('Could not open "sales.duckdb": Access is denied.')
    await app.click(app.one('.status-text button'))
    const dialog = app.one<HTMLDialogElement>('dialog.notice-detail')
    expect(dialog.open).toBe(true)
    const text = app.one('pre', dialog)
    expect(text.textContent).toBe(whole)
    expect(document.activeElement).toBe(text)
    await app.click(dialog.querySelectorAll('button')[0])
    expect(app.api.copyText).toHaveBeenCalledWith(whole)
  })

  it('keeps what is being read when another message comes, and then gives the keyboard to the editor', async () => {
    const app = await failing()
    app.one('.status-text button').focus()
    await app.click(app.one('.status-text button'))
    // A database file made anew by a run, say, tells of itself meanwhile. The button goes with the message.
    app.editor.props().onFormatted({ changed: true, problems: [] })
    await settle()
    expect(app.host.querySelector('.status-text button')).toBeNull()
    expect(app.one('.notice-detail pre').textContent).toBe(whole)
    await app.click(app.host.querySelectorAll('.notice-detail button')[1])
    expect(app.host.querySelector('.notice-detail')).toBeNull()
    expect(document.activeElement).toBe(app.one('.fake-editor'))
  })

  it('is no button when all of it is there', async () => {
    const app = await startPage()
    await app.command('reopenQuery')
    expect(app.status()).toBe('There is no closed query to reopen.')
    expect(app.host.querySelector('.status-text button')).toBeNull()
  })
})

describe('text that could not be put on the clipboard', () => {
  it('is said, and no longer once text could', async () => {
    const app = await startPage()
    const tell = async (why: string | null): Promise<void> => {
      for (const call of app.told.copyProblem) call(why)
      await settle()
    }
    await tell('another program is using the clipboard')
    const text = 'Nothing was copied: another program is using the clipboard. The clipboard is as it was. Try again.'
    expect(app.notice()).toEqual({ text, error: true })
    await tell(null)
    expect(app.notice()).toBeNull()
    // In the value viewer too, which the status bar is behind.
    await app.result([['ann']])
    app.one('.grid-cell').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await settle()
    await tell('another program is using the clipboard')
    expect(app.one('.value-viewer [role="status"]').textContent).toBe('Nothing was copied: another program is using the clipboard.')
    await tell(null)
    expect(app.one('.value-viewer [role="status"]').textContent).toBe('')
    app.host.querySelectorAll<HTMLElement>('.value-viewer .dialog-button')[1].click()
    await settle()
    // Other news is left where it is.
    await app.command('reopenQuery')
    await tell(null)
    expect(app.notice()?.text).toBe('There is no closed query to reopen.')
  })
})

describe('a failed save of results', () => {
  it('names the file without its folders and says why', async () => {
    const path = 'C:\\Users\\anna\\out\\r.csv'
    const app = await startPage({
      main: {
        startExport: async () => ({ id: 1, path }),
        writeExport: async () => Promise.reject(new Error(`EACCES: permission denied, write '${path}'`))
      }
    })
    await app.result([[1]])
    await app.command('saveResults')
    expect(app.notice()).toEqual({
      text: 'Could not save the results to "r.csv": EACCES: permission denied',
      detail: `${path}\nEACCES: permission denied, write '${path}'`,
      error: true
    })
  })

  it('does so for Parquet, whose file DuckDB writes under another name first', async () => {
    const path = 'C:\\out\\r.parquet'
    const part = 'C:\\out\\.r-12.part'
    const app = await startPage({ main: { startExport: async () => ({ id: null, path, part }) } })
    await app.result([[1]], {}, { sql: 'select 1', context: 'memory.main' })
    await app.command('saveResults')
    await app.answer('exportParquet', `IO Error: Cannot open file "${part}": The disk is full.`, false)
    expect(app.notice()?.text).toBe('Could not save the results to "r.parquet": The disk is full.')
  })
})

describe('what the status bar has no room for', () => {
  const path = 'C:\\Users\\someone\\Documents\\Quarterly Sales Reporting\\results.csv'
  const saved = 'Saved 3 rows to "results.csv" in C:\\Users\\someone\\Documents\\Quarterly Sales Reporting.'
  const files = { startExport: async () => ({ id: 1, path }), writeExport: async () => undefined, endExport: async () => undefined }
  /** Saves a result of three rows, cut off when `truncated` says so, and gives what the status bar then says. */
  const save = async (app: StartedPage, truncated: boolean): Promise<ShownNotice | null> => {
    await app.result([[1], [2], [3]], { truncated })
    await app.command('saveResults')
    return app.notice()
  }

  it('is in the tooltips, of what is said of the run and of each item, all of it', async () => {
    const app = await startPage()
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }] })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 200_000, truncated: true })
    await app.end({ transaction: true })
    expect(app.one('.status-text').getAttribute('title')).toBe('Query executed successfully.')
    app.editor.props().onTabMovesFocus!(true)
    await settle()
    const items = [...app.host.querySelectorAll('.status-item')].map((item) => [item.textContent, item.getAttribute('title')])
    expect(items).toHaveLength(6)
    for (const [text, title] of items) expect(title).toContain(text)
  })

  it('is in its tooltip, with whatever more there is to say', async () => {
    const app = await startPage({ main: files })
    const news: Notice = { text: saved, error: false }
    await save(app, false)
    const { text, title } = { text: app.status(), title: app.one('.status-text').getAttribute('title') }
    expect({ text, title }).toEqual({ text: news.text, title: news.text })
    const { StatusBar } = await import('../src/renderer/src/components/StatusBar')
    const { initialState } = await import('../src/renderer/src/state/storage')
    const { engine, tabs } = initialState()
    const bar = renderToStaticMarkup(createElement(StatusBar, { engine, tab: tabs[0], notice: { ...news, detail: 'More.' }, tabMovesFocus: false }))
    expect(bar).toContain(`title="${news.text.replaceAll('"', '&quot;')}\n\nMore."`)
  })

  it('is not the warning that a file lacks a part of the result', async () => {
    const app = await startPage({ main: files })
    expect(await save(app, true)).toEqual({
      text: 'Saved the first 3 rows to results.csv. The result was cut off there, so the file is not all of it.',
      detail: path,
      error: false
    })
    // One without a warning says where the file is.
    expect(await save(app, false)).toEqual({ text: saved, error: false })
  })

  it('is not the types a Parquet file has other than the result', async () => {
    const app = await startPage({ main: { startExport: async () => ({ id: null, path: 'C:\\out\\r.parquet', part: 'C:\\out\\r.part' }) } })
    await app.result([[1]], {}, { sql: 'select 1' } as ResultSource)
    await app.command('saveResults')
    await app.answer('exportParquet', { rows: 1, cancelled: false, retyped: [{ column: 'a', from: 'HUGEINT', to: 'DECIMAL' }] })
    expect(app.notice()).toMatchObject({ detail: 'C:\\out\\r.parquet', error: false })
    expect(app.notice()?.text).toMatch(/ to r\.parquet\. .*a HUGEINT as DECIMAL/)
  })

  it('is there until the next action when it warns, and otherwise for a moment', async () => {
    const app = await startPage({ main: files })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warning = await save(app, true)
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(app.notice()).toEqual(warning)
    await save(app, false)
    vi.advanceTimersByTime(3_900)
    await settle()
    expect(app.notice()).not.toBeNull()
    vi.advanceTimersByTime(200)
    await settle()
    expect(app.notice()).toBeNull()
  })
})

describe('an open transaction', () => {
  const shown = (app: StartedPage): boolean => app.items().includes('Open transaction')
  const titles = (app: StartedPage): (string | null)[] =>
    [...app.host.querySelectorAll('.doc-tab-title')].map((tab) => tab.getAttribute('title'))

  it('is said for its own query window from the end of the run that left it open to the end of the one that ends it', async () => {
    const app = await startPage()
    expect(shown(app)).toBe(false)
    await app.command('execute')
    await app.end({ transaction: true })
    expect(shown(app)).toBe(true)
    expect(app.one('.is-transaction').getAttribute('title')).toMatch(/COMMIT .*ROLLBACK/)
    expect(titles(app)).toEqual(['SQLQuery1.sql\nOpen transaction'])
    expect(app.one('.doc-tab-transaction').getAttribute('aria-label')).toBe('Open transaction')
    // Another window has none, and the tab of the first says that it has.
    await app.command('newQuery')
    expect(shown(app)).toBe(false)
    expect(titles(app)).toEqual(['SQLQuery1.sql\nOpen transaction', 'SQLQuery2.sql'])
    await app.click(app.one('.doc-tab-list'))
    const listedQueries = [...app.host.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent)
    expect(listedQueries).toEqual(['SQLQuery1.sql (open transaction)', 'SQLQuery2.sql'])
    await app.press('Escape')
    await app.command('previousQuery')
    await app.command('execute')
    await app.end({ transaction: false })
    expect(shown(app)).toBe(false)
    expect(titles(app)[0]).toBe('SQLQuery1.sql')
  })

  it('is known after a reload, from what the engine says, and is gone with the window or the engine', async () => {
    const saved = { tabs: [{ id: 'q', title: 'q', database: 'memory' }], activeId: 'q', nextNumber: 2 }
    const stored = { 'queryworkshop.tabs': JSON.stringify(saved) }
    const app = await startPage({ stored, transactions: ['q'] })
    expect(shown(app)).toBe(true)
    await app.command('closeQuery')
    expect(shown(app)).toBe(false)
    stopPage()
    const other = await startPage({ stored, transactions: ['q'] })
    other.told.exited!('exit code 5')
    await settle()
    expect(shown(other)).toBe(false)
  })
})

describe('Refresh in Object Explorer', () => {
  const refresh = async (app: StartedPage): Promise<void> => app.click(app.one('[aria-label="Refresh Object Explorer"]'))

  it('is said once the engine has answered, and says why when it could not be done', async () => {
    const app = await startPage()
    await refresh(app)
    expect(app.notice()).toBeNull()
    await app.answer('refreshCatalog')
    expect(app.notice()).toEqual({ text: 'Object Explorer refreshed.', error: false })
    await refresh(app)
    await app.answer('refreshCatalog', 'IO Error: file is not a database', false)
    expect(app.notice()).toMatchObject({ text: 'Could not refresh Object Explorer: file is not a database', error: true })
  })

  it('does not cover what the query window is busy with', async () => {
    const app = await startPage()
    await refresh(app)
    await app.command('execute')
    await app.answer('refreshCatalog')
    expect(app.status()).toBe('Executing query…')
  })
})

describe('a catalog that cannot be read', () => {
  /** The state of a page of its own, with what is kept of it. */
  const started = async () => {
    await startPage()
    const { reducer } = await import('../src/renderer/src/state/reducer')
    const { initialState, loadDatabases, saveDatabases } = await import('../src/renderer/src/state/storage')
    let state = initialState()
    const say = (event: EngineEvent) => (state = reducer(state, { type: 'engine', now: 0, event }))
    return { say, loadDatabases, saveDatabases, catalog: (...databases: CatalogDatabase[]) => say({ type: 'catalog', catalog: databases }) }
  }

  it('leaves the last one, with why it may be out of date until the next', async () => {
    const { say, catalog } = await started()
    catalog(listed('memory'))
    const failed = say({ type: 'catalogFailed', text: 'file is not a database' })
    expect(failed).toMatchObject({ catalogProblem: 'file is not a database', catalog: [listed('memory')] })
    expect(catalog(listed('memory')).catalogProblem).toBeNull()
    say({ type: 'catalogFailed', text: 'file is not a database' })
    expect(say({ type: 'fatal', text: 'gone' }).catalogProblem).toBeNull()
  })

  it('in one database keeps that one remembered, and its tables among the suggestions', async () => {
    const { catalog, saveDatabases, loadDatabases } = await started()
    const orders = { kind: 'table' as const, schema: 'main', name: 'orders', columns: [] }
    const read = { ...listed('sales'), objects: [orders] }
    const unread = { ...listed('sales'), problem: 'locked' }
    catalog(listed('memory'), read)
    for (let times = 0; times < 2; times++) {
      const state = catalog(listed('memory'), unread)
      // The tree shows it as the engine tells it; only the editor goes on with what was there.
      expect(state.catalog[1].objects).toEqual([])
      expect(state.namedCatalog[1].objects).toEqual([orders])
      saveDatabases(state.catalog, [])
      expect(loadDatabases()).toEqual([{ name: 'sales', path: pathOf('sales'), readOnly: false }])
    }
    // Another file under the same name is not the one that was read.
    const other = { ...listed('sales', 'D:\\other.duckdb'), problem: 'locked' }
    expect(catalog(other).namedCatalog[0].objects).toEqual([])

    const app = await startPage()
    await app.catalog(read)
    await app.catalog(unread)
    expect(app.editor.props().catalog[1].objects).toEqual([orders])
  })
})

describe('the end of the engine', () => {
  it('says how it ended in the messages, where that is known', async () => {
    const said = async (why: string): Promise<string[]> => {
      const app = await startPage()
      app.told.exited!(why)
      await settle()
      return app.messages()
    }
    expect(await said('exit code 5')).toEqual(['The database engine stopped unexpectedly (exit code 5). Run a query to restart it.'])
    stopPage()
    expect(await said('')).toEqual(['The database engine stopped unexpectedly. Run a query to restart it.'])
  })
})

describe('the engine stopping', () => {
  it('is told in every query window whose open transaction went with it', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('newQuery')
    await app.command('execute')
    await app.end()
    await app.command('newQuery')
    app.told.exited!('exit code 1')
    await settle()
    const [inTransaction, idle] = app.tabs()
    const { LOST_TRANSACTION } = await import('../src/renderer/src/state/reducer')
    const stopped = 'The database engine stopped unexpectedly (exit code 1). Run a query to restart it.'
    // The one that is showing says so at once.
    expect(app.status()).toBe('The database engine stopped. See Messages.')
    expect(await app.messages()).toEqual([stopped])
    await app.goTo(inTransaction.id)
    expect(app.status()).toBe('The database engine stopped. See Messages.')
    expect(app.one('.messages-body')).toBeTruthy()
    expect(await app.messages()).toEqual([stopped, LOST_TRANSACTION])
    // Nor would closing it lose anything any more.
    expect(app.told.close!()).toMatchObject({ transactions: 0 })
    await app.goTo(idle.id)
    expect(app.status()).toBe('Query executed successfully.')
    expect(await app.messages()).toEqual([])
  })

  it('is said with what went with it, until the next run', async () => {
    const app = await startPage()
    const table = (name: string, schema = 'main') => ({ schema, name, kind: 'table' as const, columns: [] })
    await app.command('execute')
    await app.end({ schema: 's2', temporary: [table('tmp1')], variables: true })
    await app.say({ type: 'catalog', catalog: [{ ...listed('memory'), objects: [table('orders'), table('deep', 's2')] }, { ...listed('sales'), objects: [table('kept')] }] })
    await app.command('newQuery')
    app.told.exited!('exit code 1')
    await settle()
    const inMemory = 'These were only in memory and are gone: orders and s2.deep.'
    expect((await app.messages()).slice(1)).toEqual([inMemory])
    await app.goTo(app.tabs()[0].id)
    expect((await app.messages()).slice(1)).toEqual([
      'The temporary table of this query window is gone: tmp1. The variables set in this query window are gone. This query window was in the schema s2, and is in main of memory again.',
      inMemory
    ])
    await app.command('execute')
    expect(app.status()).toBe('Executing query…')
    await app.end()
    expect(app.status()).toBe('Query executed successfully.')
  })

  it('is not said to have rolled back what the run it interrupted may have committed', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('execute')
    app.told.exited!('exit code 1')
    await settle()
    const { LOST_TRANSACTION, MAYBE_LOST_TRANSACTION } = await import('../src/renderer/src/state/reducer')
    const texts = await app.messages()
    expect(texts).toContain(MAYBE_LOST_TRANSACTION)
    expect(texts).not.toContain(LOST_TRANSACTION)
  })
})

describe('Tab moving the keyboard', () => {
  it('is told to the menu as the page starts and whenever it changes', async () => {
    const setTabMovesFocus = vi.fn()
    const app = await startPage({ main: { setTabMovesFocus } })
    expect(setTabMovesFocus.mock.calls).toEqual([[false]])
    app.editor.props().onTabMovesFocus!(true)
    await settle()
    app.editor.props().onTabMovesFocus!(false)
    await settle()
    expect(setTabMovesFocus.mock.calls).toEqual([[false], [true], [false]])
  })
})
