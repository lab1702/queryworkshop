// @vitest-environment happy-dom
// Query text there is no room to keep for the next launch: what the page says of it, and that it is kept once it fits.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

/** What the page keeps, as the page last started has it. */
const storage = () => import('../src/renderer/src/state/storage')

afterEach(stopPage)

describe('query text that did not fit', () => {
  it('is kept once there is room for it again, so that closing does not warn of it', async () => {
    const app = await startPage({ room: 1500 })
    const first = app.active()
    const { saveSql } = await storage()
    expect(saveSql(first, 'a'.repeat(800))).toBe(true)
    await app.command('newQuery')
    const second = app.active()
    const text = 'b'.repeat(600)
    app.editor.type(second, text)
    expect(saveSql(second, text)).toBe(false)
    await settle()
    expect(app.told.close!()).toMatchObject({ unsaved: ['SQLQuery2.sql'] })
    await app.goTo(first)
    await app.command('closeQuery')
    expect(app.told.close!()).toMatchObject({ unsaved: [] })
    expect(app.kept.get(`queryworkshop.sql.${second}`)).toBe(text)
  })

  it('is not told of again each time it is tried and still does not fit', async () => {
    const app = await startPage({ room: 1000 })
    const { initialState, keepUnkeptSql, stageSql } = await storage()
    const { closeRisks } = await import('../src/renderer/src/state/closing')
    const full = 'There is too much query text to keep between sessions. Save your queries to files before closing Query Workshop.'
    // Text of a window the editor has not shown yet, which is only where it was staged.
    stageSql('new', 'b'.repeat(2000))
    await settle()
    expect(app.notice()?.text).toBe(full)
    // The next thing done clears it, and it is not said again.
    await app.goTo(app.active())
    expect(app.notice()).toBeNull()
    keepUnkeptSql(() => undefined)
    await settle()
    expect(app.notice()).toBeNull()
    const shown = [{ ...initialState().tabs[0], id: 'new', dirty: true }]
    expect(closeRisks(shown).unsaved).toEqual(['SQLQuery1.sql'])
    // As the editor has it now, it fits.
    keepUnkeptSql(() => 'b')
    expect(closeRisks(shown).unsaved).toEqual([])
  })
})

describe('the closed queries kept for the next launch', () => {
  const close = async (app: StartedPage, sql: string): Promise<void> => {
    await app.command('newQuery')
    app.editor.type(app.active(), sql)
    await app.command('closeQuery')
  }
  const listed = (app: StartedPage): string[] => JSON.parse(app.kept.get('queryworkshop.closed') ?? '[]').map(({ sql }: { sql: string }) => sql)

  it('come back there, the last one first, each where it was', async () => {
    const first = await startPage()
    await close(first, 'select 1')
    await first.command('newQuery')
    const middle = first.active()
    first.editor.type(middle, 'select 2')
    first.editor.views.set(middle, { cursor: 7 })
    await first.command('newQuery')
    await first.goTo(middle)
    await first.command('closeQuery')
    // Under other ids than those this page has for its new windows, as in the app no two are alike.
    const stored = Object.fromEntries([...first.kept].map((each) => each.map((text) => text.replaceAll(/\bid(?=\d)/g, 'old'))))
    stopPage()
    const next = await startPage({ stored })
    const before = next.tabs().length
    await next.command('reopenQuery')
    expect(next.tabs().findIndex(({ id }) => id === next.active())).toBe(1)
    expect((await storage()).loadSql(next.active())).toBe('select 2')
    expect(next.editor.views.get(next.active())).toEqual({ cursor: 7 })
    await next.command('reopenQuery')
    expect((await storage()).loadSql(next.active())).toBe('select 1')
    await next.command('reopenQuery')
    expect(next.notice()?.text).toBe('There is no closed query to reopen.')
    expect(next.tabs()).toHaveLength(before + 2)
    expect(next.kept.has('queryworkshop.closed')).toBe(false)
  })

  it('are only those without a file, and the last ones there is room for', async () => {
    const { keepClosed, loadClosed, MOST_CLOSED_CHARACTERS } = await storage()
    const app = await startPage()
    const query = (sql: string, path?: string) => ({ title: 'q', database: 'memory', databaseFile: null, dirty: true, sql, path })
    const half = 'x'.repeat(MOST_CLOSED_CHARACTERS / 2)
    keepClosed([query('a'), query(`${half}1`), query('b', 'C:\\b.sql'), query(`${half}2`), query('c')])
    expect(loadClosed().map(({ sql }) => sql.at(-1))).toEqual(['a', '2', 'c'])
    // One that is not as the app wrote it, as from another version, is left out.
    app.kept.set('queryworkshop.closed', '[null,{"title":"x"},{"title":"y","sql":"select 3","database":"memory","at":"1","view":4}]')
    expect(loadClosed()).toEqual([{ title: 'y', sql: 'select 3', database: 'memory', dirty: false }])
    app.kept.set('queryworkshop.closed', '{"not":')
    expect(loadClosed()).toEqual([])
  })

  it('make room for the text of the open windows, the oldest first', async () => {
    const app = await startPage({ room: 4300 })
    const { saveSql, loadSql } = await storage()
    for (const each of ['1', '2', '3']) await close(app, each.repeat(1000))
    expect(listed(app)).toHaveLength(3)
    expect(saveSql(app.active(), 'w'.repeat(1500))).toBe(true)
    expect(loadSql(app.active())).toBe('w'.repeat(1500))
    expect(listed(app).map((sql) => sql[0])).toEqual(['2', '3'])
    // They are not lost for a text that would not fit without them either.
    expect(saveSql(app.active(), 'w'.repeat(5000), true)).toBe(false)
    expect(listed(app).map((sql) => sql[0])).toEqual(['2', '3'])
  })
})

describe('query text that is kept', () => {
  it('is said to the main process, which sends it to disk, and so is the list of the windows', async () => {
    const app = await startPage()
    const said = vi.mocked(app.api.storageChanged)
    expect(said).toHaveBeenCalled()
    said.mockClear()
    const { saveSql } = await storage()
    saveSql(app.active(), 'select 1')
    expect(said).toHaveBeenCalledTimes(1)
    await app.command('newQuery')
    expect(said).toHaveBeenCalledTimes(2)
  })
})
