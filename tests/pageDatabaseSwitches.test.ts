// @vitest-environment happy-dom
// The page while the engine has not yet made a query window's switch to another database: what the dropdown and
// the status bar show, and where what is run, saved, opened or closed meanwhile ends up.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloseAnswer, ResultSource } from '../src/shared/protocol'
import { attached, pathOf, settle, startPage, stopPage } from './helpers/page'
import type { Options } from './helpers/page'

afterEach(stopPage)

/** The page with the databases x and y beside the one its query window is in. */
const start = async (options?: Options) => {
  const app = await startPage(options)
  await app.catalog('x', 'y')
  return app
}

describe('every move of a query window to another database', () => {
  it('waits for the one before it, those of the dropdown and of a database file just opened alike', async () => {
    const app = await start()
    const id = app.active()
    await app.pick('x')
    await app.pick('y')
    await app.drop(pathOf('a'))
    await app.answer('attach', attached('a'))
    expect(app.moves()).toEqual([`${id}: x`])
    await app.answer('useDatabase', 'x')
    expect(app.moves()).toEqual([`${id}: x`, `${id}: y`])
    await app.answer('useDatabase', 'y')
    expect(app.moves()).toEqual([`${id}: x`, `${id}: y`, `${id}: a`])
    await app.answer('useDatabase', 'a')
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'a' })
  })

  it('is said when it fails, and not when the window was closed before it was sent', async () => {
    const app = await start()
    await app.pick('x')
    await app.answer('useDatabase', 'Catalog Error: no such database\nmore of it', false)
    expect(app.notice()).toEqual({
      text: 'Could not switch to "x": Catalog Error: no such database',
      detail: 'Catalog Error: no such database\nmore of it',
      error: true
    })
    await app.pick('x')
    await app.pick('y')
    await app.command('closeQuery')
    await app.answer('useDatabase', 'x')
    expect(app.notice()).toBeNull()
  })

  it('shows the database chosen while it is pending, in a box that stays open to the keys', async () => {
    const app = await start()
    await app.pick('x')
    expect(app.box()).toEqual({ value: 'x', disabled: false })
    await app.pick('y')
    expect(app.box()).toEqual({ value: 'y', disabled: false })
    await app.answer('useDatabase', 'x')
    expect(app.box().value).toBe('y')
    // It goes back to where the window is when the switch fails.
    await app.answer('useDatabase', 'Catalog Error: gone', false)
    expect(app.box().value).toBe('x')
    // Only a window that is busy has no choice of it.
    await app.command('execute')
    expect(app.box()).toEqual({ value: 'x', disabled: true })
  })
})

describe('F5 or Ctrl+L just after a database is chosen', () => {
  it('runs at once when no switch is pending', async () => {
    const app = await start()
    await app.command('execute')
    expect(app.runs()).toMatchObject([{ database: 'memory', plan: undefined }])
    await app.end()
    await app.command('estimatedPlan')
    expect(app.runs()[1]).toMatchObject({ database: 'memory', plan: 'estimated' })
  })

  it('waits for the switches, then runs the text it was given where the window ended up', async () => {
    const app = await start()
    const id = app.active()
    app.editor.type(id, 'select 1 as asked')
    await app.pick('x')
    await app.command('execute')
    // Chosen while the run waits, and typed: the first is waited for, and the second is for the next run.
    await app.pick('y')
    app.editor.type(id, 'select 2 as later')
    await app.answer('useDatabase', 'x')
    expect(app.runs()).toEqual([])
    // The engine says how it spells the name, which the page may not show yet.
    await app.answer('useDatabase', 'Y')
    expect(app.runs()).toMatchObject([{ tabId: id, sql: 'select 1 as asked', database: 'Y' }])
  })

  it('runs in the new database also where F5 comes before the page has drawn that the switch is over', async () => {
    const app = await start()
    await app.pick('x')
    const answered = app.answer('useDatabase', 'x')
    // The page has heard the answer by then, and nothing else has had its turn.
    for (let step = 0; step < 20; step++) await Promise.resolve()
    await app.press('F5')
    await answered
    expect(app.runs()).toMatchObject([{ database: 'x' }])
  })

  it('has the status bar say it waits for as long as it does, and not by a notice that goes', async () => {
    const app = await start()
    app.editor.props().onFormatted({ changed: true, problems: [] })
    await settle()
    expect(app.status()).toBe('Formatted.')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.pick('x')
    await app.command('execute')
    expect(app.status()).toBe('Waiting for this query window to switch to "x".')
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(app.status()).toBe('Waiting for this query window to switch to "x".')
    await app.pick('y')
    expect(app.status()).toBe('Waiting for this query window to switch to "y".')
    // Another window has nothing waiting.
    const id = app.active()
    await app.command('newQuery')
    expect(app.status()).toBe('Connected.')
    await app.goTo(id)
    await app.answer('useDatabase', 'x')
    await app.answer('useDatabase', 'y')
    expect(app.status()).toBe('Executing query…')
  })

  it('does not run after the last switch failed', async () => {
    const app = await start()
    await app.pick('x')
    await app.command('execute')
    await app.answer('useDatabase', 'Catalog Error: gone', false)
    expect(app.runs()).toEqual([])
    expect(app.status()).toBe('Could not switch to "x": Catalog Error: gone')
    expect(app.button('Execute').disabled).toBe(false)
  })

  it('does not run in a window that is being closed, which is said', async () => {
    const questions: ((answer: CloseAnswer) => void)[] = []
    const app = await start({ main: { confirmClose: () => new Promise((resolve) => questions.push(resolve)) } })
    const id = app.active()
    // A transaction to be asked about, which keeps the question open.
    await app.command('execute')
    await app.end({ transaction: true })
    await app.pick('x')
    await app.command('execute')
    await app.command('closeQuery')
    expect(questions).toHaveLength(1)
    await app.answer('useDatabase', 'x')
    expect(app.runs()).toHaveLength(1)
    expect(app.notice()).toEqual({
      text: 'The query was not run: this query window was being closed when it had switched databases.',
      error: true
    })
    // Called off, the window is as it was.
    questions[0]('cancel')
    await settle()
    expect(app.active()).toBe(id)
    await app.command('execute')
    expect(app.runs()).toHaveLength(2)
  })

  it('sends one run however often it is pressed while it waits, and Cancel calls it off', async () => {
    const app = await start()
    await app.pick('x')
    await app.command('execute')
    await app.command('execute')
    await app.command('estimatedPlan')
    await app.answer('useDatabase', 'x')
    expect(app.runs()).toHaveLength(1)
    await app.end()

    await app.pick('y')
    await app.command('execute')
    expect(app.button('Execute').disabled).toBe(true)
    await app.click(app.button('Cancel Executing Query'))
    expect(app.notice()).toEqual({
      text: 'The query was not run. It was waiting for this query window to switch databases.',
      error: false
    })
    await app.answer('useDatabase', 'y')
    expect(app.runs()).toHaveLength(1)
    // Nothing was running, so there was nothing to cancel in the engine.
    expect(app.sent.filter(({ type }) => type === 'cancel')).toEqual([])
  })
})

describe('what else runs in a query window or takes its database', () => {
  const parquet: Options = { main: { startExport: async () => ({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' }) } }
  const source = { sql: 'select 1' } as ResultSource

  it('saves results as Parquet in the database a pending switch leaves the window in', async () => {
    const app = await start(parquet)
    await app.result([[1]], {}, source)
    await app.pick('x')
    await app.command('saveResults')
    const saves = () => app.sent.filter((each) => each.type === 'exportParquet')
    expect(saves()).toEqual([])
    await app.answer('useDatabase', 'X')
    expect(saves()).toMatchObject([{ database: 'X', path: 'C:\\r.parquet', part: 'C:\\r.part' }])
    // One where the switch fails is saved from where the window still is.
    await app.answer('exportParquet', { rows: 1, cancelled: false })
    await app.pick('y')
    await app.command('saveResults')
    await app.answer('useDatabase', 'Catalog Error: gone', false)
    expect(saves()[1]).toMatchObject({ database: 'X' })
  })

  it('saves nothing as Parquet when the window was closed meanwhile, which is said', async () => {
    const app = await start(parquet)
    await app.result([[1]], {}, source)
    const id = app.active()
    await app.command('newQuery')
    await app.goTo(id)
    await app.pick('x')
    await app.command('saveResults')
    await app.command('closeQuery')
    await app.answer('useDatabase', 'x')
    expect(app.sent.filter((each) => each.type === 'exportParquet')).toEqual([])
    expect(app.notice()?.text).toBe('These results are no longer there. Run the query again.')
    // The main process lets go of the file it was to write all the same.
    expect(app.api.parquetDone).toHaveBeenCalledWith('C:\\r.part')
  })

  it('previews dropped data files in the database a pending switch leaves the active window in', async () => {
    const app = await start()
    await app.pick('x')
    await app.drop('C:\\data\\rows.csv')
    expect(app.runs()).toEqual([])
    await app.answer('useDatabase', 'x')
    expect(app.runs()).toMatchObject([{ database: 'x', file: pathOf('x') }])
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'x', 'rows.csv': 'x' })
  })

  it('starts a new query window in the database chosen for the one it came from', async () => {
    const app = await start()
    await app.pick('x')
    await app.command('newQuery')
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'memory', 'SQLQuery2.sql': 'x' })
    // One chosen in Object Explorer is where it says, whatever is pending.
    await app.explorer('y', 'New Query')
    expect(app.box().value).toBe('y')
    await app.command('execute')
    expect(app.runs()).toMatchObject([{ database: 'y', file: pathOf('y') }])
  })
})

describe('a query window made while the one it comes from is being switched to another database', () => {
  const script = { text: 'delete from t', encoding: 'utf8' as const, converted: false, stamp: { mtimeMs: 1, size: 1 } }

  it('starts in the database chosen, when it is for a script that is opened', async () => {
    const app = await startPage({ main: { chooseFiles: async () => ['C:\\q.sql'], readTextFile: async () => script } })
    await app.catalog('x')
    await app.pick('x')
    await app.command('openFile')
    expect(app.databases()['q.sql']).toBe('x')
    await app.answer('useDatabase', 'x')
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'x', 'q.sql': 'x' })
  })

  it('starts there also when it takes the place of the last one, which was closed', async () => {
    const app = await startPage()
    await app.catalog('x')
    await app.pick('x')
    await app.command('closeQuery')
    expect(app.databases()).toEqual({ 'SQLQuery2.sql': 'x' })
  })
})

describe('closing a query window while its database switches are pending', () => {
  it('sends none of them that are still to be sent, and drops a run that waits for them', async () => {
    const app = await start()
    const id = app.active()
    await app.pick('x')
    await app.pick('y')
    await app.command('execute')
    await app.command('closeQuery')
    expect(app.sent.at(-1)).toEqual({ type: 'closeTab', tabId: id })
    const sent = app.sent.length
    await app.answer('useDatabase', 'x')
    expect(app.sent).toHaveLength(sent)
    expect(app.runs()).toEqual([])
  })
})

describe('Change Database', () => {
  it('goes to the dropdown, and says why where that is not to be used', async () => {
    const app = await start()
    const box = app.one<HTMLSelectElement>('.database-box')
    expect(document.activeElement).not.toBe(box)
    await app.command('chooseDatabase')
    expect(document.activeElement).toBe(box)
    await app.press('F6')
    expect(document.activeElement).not.toBe(box)
    // From anywhere but the editor by the page itself.
    app.one<HTMLElement>('.doc-tab-title').focus()
    await app.press('u', { ctrlKey: true, code: 'KeyU' })
    expect(document.activeElement).toBe(box)
    await app.press('F6')
    await app.command('execute')
    await app.command('chooseDatabase')
    expect(document.activeElement).not.toBe(box)
    expect(app.notice()?.text).toBe('The database can be changed once the query has finished.')
  })
})
