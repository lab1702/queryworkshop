// @vitest-environment happy-dom
// Query text there is no room to keep for the next launch: what the page says of it, and that it is kept once it fits.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'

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
