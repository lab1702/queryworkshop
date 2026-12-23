// @vitest-environment happy-dom
// Files opened in the page: a script known by its real path, what a query window kept from the last session
// shows, the query window and mode a database is opened in, and a database that could not be opened again.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueryWorkshopApi, TextFile } from '../src/shared/protocol'
import { SETTLING_MS } from '../src/renderer/src/scriptsOnDisk'
import { attached, listed, pathOf, settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const read = (text: string, more: Partial<TextFile> = {}): TextFile => ({
  text,
  encoding: 'utf8',
  converted: false,
  stamp: { mtimeMs: 2, size: text.length },
  ...more
})

/** A file found empty is looked at again a moment later, which a slow machine may take a while over. */
const WHILE_EMPTY = { timeout: 10_000 }

describe('a data file in the page', () => {
  const csv = 'C:\\data\\big.csv'
  const recentOf = (app: StartedPage): { path: string; kind: string }[] => JSON.parse(app.kept.get('queryworkshop.recent') ?? '[]')

  it('is on the recent list once it is opened or dropped, and is shown again from there', async () => {
    const app = await startPage({ main: { chooseFiles: async () => [csv] } })
    await app.command('openFile')
    expect(recentOf(app)).toEqual([{ path: csv, kind: 'data' }])
    const first = app.runs().at(-1)!
    await app.end()
    await app.drop('C:\\data\\a.parquet', 'C:\\data\\notes.log')
    expect(recentOf(app).map(({ path }) => path)).toEqual(['C:\\data\\a.parquet', csv])
    await app.end()
    app.told.open!(csv, false)
    await settle()
    expect(app.runs()).toHaveLength(3)
    expect(app.runs().at(-1)!.sql).toBe(first.sql)
    expect(app.tabs().at(-1)).toMatchObject({ title: 'big.csv (2)', active: true })
    expect(recentOf(app).map(({ path }) => path)).toEqual([csv, 'C:\\data\\a.parquet'])
  })

  it('is taken off the list where it is gone, which is said, and nothing is run', async () => {
    const stored = { 'queryworkshop.recent': JSON.stringify([{ path: csv, kind: 'data' }]) }
    const app = await startPage({ stored, main: { fileIsGone: async () => true } })
    app.told.open!(csv, false)
    await settle()
    expect(app.notice()).toEqual({ text: '"big.csv" is no longer there. It has been taken off the recent list.', detail: csv, error: true })
    expect(app.runs()).toEqual([])
    expect(recentOf(app)).toEqual([])
  })
})

describe('a script in the page', () => {
  const real = '\\\\server\\home\\me\\report.sql'
  const mapped = 'H:\\report.sql'

  it('is known by its real path, and gone to however its path is given', async () => {
    const picked = [[mapped], [real], [mapped]]
    const recent: string[][] = []
    const app = await startPage({
      main: {
        chooseFiles: async () => picked.shift() ?? [],
        readTextFile: async () => read('select 1', { path: real }),
        setRecentFiles: (paths) => void recent.push(paths)
      }
    })
    await app.command('openFile')
    const opened = app.active()
    expect(app.tabs().at(-1)).toMatchObject({ title: 'report.sql', file: { path: real } })
    // Listed once, by that path.
    expect(recent.at(-1)).toEqual([real])
    for (let again = 0; again < 2; again++) {
      await app.command('newQuery')
      await app.command('openFile')
      expect(app.active()).toBe(opened)
    }
    expect(app.tabs().filter(({ title }) => title === 'report.sql')).toHaveLength(1)
    expect(recent.at(-1)).toEqual([real])
  })

  it('is opened once when it is asked for by two paths at the same time', async () => {
    const reads: (() => void)[] = []
    const app = await startPage({
      main: { readTextFile: () => new Promise((resolve) => reads.push(() => resolve(read('select 1', { path: real })))) }
    })
    await app.drop(mapped)
    await app.drop(real)
    expect(reads).toHaveLength(2)
    for (const answer of reads) answer()
    await settle()
    expect(app.tabs().map(({ title }) => title)).toEqual(['SQLQuery1.sql', 'report.sql'])
  })
})

describe('a query window kept from the last session', () => {
  const path = 'H:\\report.sql'
  const start = (file: object, dirty: boolean, main: Partial<QueryWorkshopApi> = {}) =>
    startPage({
      stored: {
        'queryworkshop.tabs': JSON.stringify({
          tabs: [{ id: 'q', title: 'report.sql', database: 'memory', file: { path, encoding: 'utf8', stamp: { mtimeMs: 1, size: 8 }, ...file }, dirty }],
          activeId: 'q',
          nextNumber: 2
        }),
        'queryworkshop.sql.q': 'select 1'
      },
      main: { fileStamp: async () => ({ mtimeMs: 2, size: 20 }), readTextFile: async () => read('select 2 -- theirs'), ...main }
    })

  it('shows the file as it is now, and takes its real path as it is read again', async () => {
    const real = '\\\\server\\home\\me\\report.sql'
    const app = await start({}, false, { readTextFile: async () => read('select 2 -- theirs', { path: real }) })
    expect(app.editor.handle.reload).toHaveBeenCalledWith('q', 'select 2 -- theirs')
    expect(app.tabs()[0]).toMatchObject({ dirty: false, file: { path: real, stamp: { mtimeMs: 2 } } })
  })

  it('keeps its text when its file is found empty, which is said once, and saving asks first', async () => {
    const EMPTIED = '"report.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.'
    const confirmOverwrite = vi.fn(async () => 'cancel' as const)
    const app = await start({}, false, {
      fileStamp: async () => read('').stamp,
      readTextFile: async () => read(''),
      chooseFiles: async () => [path],
      confirmOverwrite,
      // The file is not the one the window was on: a save that expects that one writes nothing.
      writeTextFile: async (_path, _text, _encoding, stamp) => (stamp?.mtimeMs === 2 ? { written: true, stamp } : { written: false })
    })
    await vi.waitFor(() => {
      expect(app.notice()).toMatchObject({ text: EMPTIED, error: false })
      expect(app.tabs()[0]).toMatchObject({ dirty: true, file: { path, stamp: { mtimeMs: 1 } } })
    }, WHILE_EMPTY)
    expect(app.editor.handle.snapshot('q').text).toBe('select 1')

    await app.command('newQuery')
    await app.command('newQuery')
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(app.notice()).toBeNull()
    // Asked for again, it is said again.
    await app.command('openFile')
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(app.active()).toBe('q')
    expect(app.notice()?.text).toBe(EMPTIED)
    expect(app.editor.handle.snapshot('q').text).toBe('select 1')
    await app.command('saveFile')
    expect(confirmOverwrite).toHaveBeenCalledTimes(1)
  })

  it('says of another file that it is not UTF-8 beside one found empty, whichever is read first', async () => {
    const [conv, empty] = ['H:\\c.sql', 'H:\\w.sql']
    const CONVERTED = '"c.sql" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.'
    const EMPTIED = '"w.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.'
    for (const first of [conv, empty]) {
      const reads = new Map<string, () => void>()
      const app = await startPage({
        stored: {
          'queryworkshop.tabs': JSON.stringify({
            tabs: [conv, empty].map((path, at) => ({
              id: `t${at}`,
              title: path.slice(3),
              database: 'memory',
              file: { path, encoding: 'utf8', stamp: { mtimeMs: 1, size: 9 } },
              dirty: false
            })),
            activeId: 't0',
            nextNumber: 2
          }),
          'queryworkshop.sql.t0': 'select 1;',
          'queryworkshop.sql.t1': 'select 1;\nselect 2;'
        },
        main: {
          fileStamp: async (path) => (path === conv ? { mtimeMs: 2, size: 16 } : { mtimeMs: 2, size: 0 }),
          readTextFile: (path) =>
            new Promise((resolve) => {
              const file = path === conv ? read("select 'café';", { converted: true }) : read('')
              reads.set(path, () => resolve({ ...file, stamp: { mtimeMs: 2, size: file.text.length } }))
            })
        }
      })
      await settle()
      for (const path of first === conv ? [conv, empty] : [empty, conv]) {
        reads.get(path)?.()
        await settle()
      }
      await vi.waitFor(() => expect(app.notice()).not.toBeNull(), WHILE_EMPTY)
      expect(app.editor.handle.reload).toHaveBeenCalledWith('t0', "select 'café';")
      expect(app.notice()).toMatchObject({ text: `${EMPTIED} ${CONVERTED}`, error: true })
      expect(app.notice()?.detail).toContain(`Not UTF-8, to be saved as UTF-8:\n${conv}`)
      stopPage()
    }
  })

  it('counts the files that are not UTF-8 apart from one found empty, which is not among them', async () => {
    const paths = ['H:\\c.sql', 'H:\\d.sql', 'H:\\w.sql']
    const app = await startPage({
      stored: {
        'queryworkshop.tabs': JSON.stringify({
          tabs: paths.map((path, at) => ({
            id: `t${at}`,
            title: path.slice(3),
            database: 'memory',
            file: { path, encoding: 'utf8', stamp: { mtimeMs: 1, size: 9 } },
            dirty: false
          })),
          activeId: 't0',
          nextNumber: 2
        }),
        ...Object.fromEntries(paths.map((_path, at) => [`queryworkshop.sql.t${at}`, 'select 1;']))
      },
      main: {
        fileStamp: async (path) => ({ mtimeMs: 2, size: path === paths[2] ? 0 : 16 }),
        readTextFile: async (path) => (path === paths[2] ? read('') : read("select 'café';", { converted: true }))
      }
    })
    await vi.waitFor(() => expect(app.notice()).not.toBeNull(), WHILE_EMPTY)
    expect(app.notice()).toMatchObject({
      text:
        '"w.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep. ' +
        '2 scripts are not UTF-8. They were read as Windows-1252 and will be saved as UTF-8.',
      error: true
    })
  })

  it('keeps its text when it has changes of its own, or when a failed save left the file incomplete', async () => {
    for (const [file, dirty] of [[{}, true], [{ incomplete: true }, false], [{ saving: true }, false]] as const) {
      const app = await start(file, dirty)
      expect(app.editor.handle.reload).not.toHaveBeenCalled()
      expect(app.tabs()[0]).toMatchObject({ dirty: true, file: { path, stamp: { mtimeMs: 1 } } })
      stopPage()
    }
  })
})

describe('database files opened for a query window', () => {
  it('all go to the window they were dropped on, also when the user has gone to another meanwhile', async () => {
    const app = await startPage()
    const first = app.active()
    await app.command('newQuery')
    const second = app.active()
    await app.goTo(first)
    await app.drop(pathOf('a'), pathOf('b'))
    await app.goTo(second)
    await app.answer('attach', attached('a'))
    await app.answer('useDatabase', 'a')
    await app.answer('attach', attached('b'))
    await app.answer('useDatabase', 'b')
    expect(app.moves()).toEqual([`${first}: a`, `${first}: b`])
    expect(app.databases()).toEqual({ 'SQLQuery1.sql': 'b', 'SQLQuery2.sql': 'memory' })
  })

  it('go to the window that was active when one was asked for in Open Recent, however long it has to wait', async () => {
    const looks: ((gone: boolean) => void)[] = []
    const app = await startPage({ main: { fileIsGone: () => new Promise((resolve) => looks.push(resolve)) } })
    const first = app.active()
    app.told.open!(pathOf('a'), false)
    await app.command('newQuery')
    looks[0](false)
    await settle()
    await app.answer('attach', attached('a'))
    expect(app.moves()).toEqual([`${first}: a`])
  })

  it('leave the window in a database chosen for it meanwhile, every one of them', async () => {
    for (const ask of ['drop', 'launch'] as const) {
      const app = await startPage()
      await app.catalog('x')
      if (ask === 'drop') await app.drop(pathOf('a'), pathOf('b'))
      else for (const name of ['a', 'b']) app.told.open!(pathOf(name), true)
      await settle()
      await app.pick('x')
      await app.answer('useDatabase', 'x')
      await app.answer('attach', attached('a'))
      await app.answer('attach', attached('b'))
      expect(app.moves()).toEqual([`${app.active()}: x`])
      expect(app.tabs()[0].database).toBe('x')
    }
  })

  it('leave it there too when it is chosen between two of them', async () => {
    const app = await startPage()
    await app.catalog('x')
    await app.drop(pathOf('a'), pathOf('b'))
    await app.answer('attach', attached('a'))
    await app.answer('useDatabase', 'a')
    await app.pick('x')
    await app.answer('useDatabase', 'x')
    await app.answer('attach', attached('b'))
    expect(app.tabs()[0].database).toBe('x')
  })

  it('move nothing once their window is closed', async () => {
    const app = await startPage()
    const first = app.active()
    await app.command('newQuery')
    await app.goTo(first)
    await app.drop(pathOf('a'))
    await app.command('closeQuery')
    await app.answer('attach', attached('a'))
    expect(app.moves()).toEqual([])
    expect(app.databases()).toEqual({ 'SQLQuery2.sql': 'memory' })
  })

  it('that cannot be opened leave the window to the file asked for before them', async () => {
    const paths = [pathOf('a'), pathOf('bad'), pathOf('worse')]
    const app = await startPage({ main: { chooseDatabase: async () => paths.shift() ?? null } })
    for (let file = 0; file < 3; file++) await app.command('openDatabase')
    await app.answer('attach', attached('a'))
    // The ones asked for last are to have the window, for as long as they may.
    expect(app.moves()).toEqual([])
    await app.answer('attach', 'IO Error: not a database', false)
    expect(app.moves()).toEqual([])
    await app.answer('attach', 'IO Error: no database either', false)
    await app.answer('useDatabase', 'a')
    expect(app.tabs()[0].database).toBe('a')
    expect(app.notice()?.text).toBe('Could not open "worse.duckdb": no database either')
  })

  it('that cannot be opened leave it in the database the user has chosen since', async () => {
    const paths = [pathOf('a'), pathOf('bad')]
    const app = await startPage({ main: { chooseDatabase: async () => paths.shift() ?? null } })
    await app.catalog('x')
    await app.command('openDatabase')
    await app.command('openDatabase')
    await app.answer('attach', attached('a'))
    await app.pick('x')
    await app.answer('attach', 'IO Error: not a database', false)
    await app.answer('useDatabase', 'x')
    expect(app.moves()).toEqual([`${app.active()}: x`])
  })
})

describe('a database file the app is given to open', () => {
  const sales = pathOf('sales')
  const stored = { 'queryworkshop.recent': JSON.stringify([{ path: sales, kind: 'database', readOnly: true }]) }
  /** Whether each database file asked for was asked for read-only. */
  const modes = (app: StartedPage): boolean[] => app.sent.flatMap((each) => (each.type === 'attach' ? [each.readOnly] : []))

  it('opens read-write, and only File > Open Recent opens one read-only again', async () => {
    const app = await startPage({ stored })
    app.told.open!(sales, false)
    await settle()
    expect(modes(app)).toEqual([true])
    await app.answer('attach', attached('sales', sales, { readOnly: true }))
    await app.answer('useDatabase', 'sales')
    app.told.open!(pathOf('other'), true)
    await settle()
    expect(modes(app)).toEqual([true, false])
  })

  it('is reopened read-write when it is found open read-only, unless the user has chosen that', async () => {
    const app = await startPage({ stored })
    app.told.open!(sales, true)
    await settle()
    expect(modes(app)).toEqual([false])
    await app.answer('attach', attached('sales', sales, { readOnly: true, alreadyAttached: true }))
    expect(app.sent.at(-1)).toMatchObject({ type: 'setReadOnly', name: 'sales', readOnly: false })
    await app.answer('setReadOnly')
    await app.answer('useDatabase', 'sales')
    expect(app.notice()).toEqual({ text: '"sales" was open read-only, and is now open read-write.', error: false })
    // Made read-only by the user since, it is left so.
    await app.catalog('sales')
    await app.explorer('sales', 'Reopen Read-Only')
    await app.answer('setReadOnly')
    app.told.open!(sales, true)
    await settle()
    await app.answer('attach', attached('sales', sales, { readOnly: true, alreadyAttached: true }))
    await app.answer('useDatabase', 'sales')
    expect(app.sent.filter(({ type }) => type === 'setReadOnly')).toHaveLength(2)
    expect(app.notice()).toEqual({ text: '"sales" is already open (read-only).', error: false })
  })
})

describe('a database that could not be reopened in another mode', () => {
  const refused = async (untouched?: true) => {
    const app = await startPage()
    await app.catalog('sales')
    await app.explorer('sales', 'Reopen Read-Only')
    // It is gone from the catalog, having been detached ahead of this or closed by it.
    await app.catalog()
    await app.answer('setReadOnly', 'IO Error: no', false, untouched)
    expect(app.notice()?.text).toBe('Could not reopen "sales": no')
    return {
      remembered: (JSON.parse(app.kept.get('queryworkshop.databases')!) as { name: string }[]).map(({ name }) => name),
      shown: [...app.host.querySelectorAll('[aria-level="2"] > .tree-detail')].map((each) => each.textContent)
    }
  }

  it('is listed as not available when the engine had closed its file, and is remembered', async () => {
    expect(await refused()).toEqual({ remembered: ['sales'], shown: ['in memory', 'not available'] })
  })

  it('is let go when the engine refused before it changed anything', async () => {
    expect(await refused(true)).toEqual({ remembered: [], shown: ['in memory'] })
  })
})

describe('the databases of the last session', () => {
  it('are asked for under their names, and one that fails is listed and keeps its name from another file', async () => {
    const saved = [{ name: 'sales', path: pathOf('sales'), readOnly: true }]
    const app = await startPage({ stored: { 'queryworkshop.databases': JSON.stringify(saved) } })
    const remembered = (): unknown => JSON.parse(app.kept.get('queryworkshop.databases')!)
    /** The names the last file asked for is not to be given. */
    const reserved = (): unknown => {
      const last = app.sent.findLast(({ type }) => type === 'attach')
      return last?.type === 'attach' ? last.unavailable : undefined
    }
    expect(app.sent[0]).toMatchObject({ type: 'attach', path: pathOf('sales'), readOnly: true, create: false, alias: 'sales' })
    // While it is being reopened its name is kept too, and the list of them is not written over.
    await app.drop('D:\\other\\sales.duckdb')
    expect(reserved()).toEqual([{ name: 'sales', path: pathOf('sales') }])
    expect(remembered()).toEqual(saved)
    await app.answer('attach', 'IO Error: locked', false)
    expect(app.notice()?.text).toBe('Could not reopen "sales": locked')
    expect(remembered()).toEqual(saved)
    await app.answer('attach', attached('sales_1', 'D:\\other\\sales.duckdb'))
    await app.answer('useDatabase', 'sales_1')
    await app.drop('D:\\third\\sales.duckdb')
    expect(reserved()).toEqual([{ name: 'sales', path: pathOf('sales') }])
    // Forgotten, it is neither listed nor remembered, and its name is free.
    await app.explorer('sales', 'Forget')
    expect(remembered()).toEqual([])
    await app.answer('attach', attached('sales_2', 'D:\\third\\sales.duckdb'))
    await app.answer('useDatabase', 'sales_2')
    await app.drop('D:\\fourth\\sales.duckdb')
    expect(reserved()).toEqual([])
  })

  it('are remembered as the engine lists them', async () => {
    const app = await startPage()
    await app.catalog('a', listed('b', pathOf('b'), true))
    expect(JSON.parse(app.kept.get('queryworkshop.databases')!)).toEqual([
      { name: 'a', path: pathOf('a'), readOnly: false },
      { name: 'b', path: pathOf('b'), readOnly: true }
    ])
  })
})

describe('a script to run', () => {
  it('is empty when it holds nothing but the blanks DuckDB skips, which are not those of JavaScript', async () => {
    const app = await startPage()
    for (const blank of ['', ' \n\t', '\u200B\u2060']) {
      app.editor.handle.getRunText = () => ({ sql: blank })
      await app.command('execute')
    }
    expect(app.runs()).toEqual([])
    // DuckDB takes this one for a character of the script, and says so better than silence does.
    app.editor.handle.getRunText = () => ({ sql: '\u2028' })
    await app.command('execute')
    expect(app.runs()).toHaveLength(1)
  })
})

describe('hiding the results pane', () => {
  it('gives the keyboard to the editor when it was in what is hidden, the splitter above it too', async () => {
    const app = await startPage()
    for (const selector of ['[aria-label="Results height"]', '.pane-tab[tabindex="0"]']) {
      app.one(selector).focus()
      await app.command('toggleResults')
      expect(app.host.querySelector('.results-pane')).toBeNull()
      expect(document.activeElement).toBe(app.one('.fake-editor'))
      await app.command('toggleResults')
    }
    // Anywhere else it is left alone.
    const elsewhere = app.one('[aria-label="Object Explorer width"]')
    elsewhere.focus()
    await app.command('toggleResults')
    expect(document.activeElement).toBe(elsewhere)
  })
})

describe('the commands of another window or dialog', () => {
  it('are not acted on while a dialog is in front, but for the one the menu has ticked already', async () => {
    const app = await startPage()
    const dialog = document.body.appendChild(document.createElement('dialog'))
    dialog.setAttribute('open', '')
    await app.command('newQuery')
    await app.press('n', { ctrlKey: true, code: 'KeyN' })
    expect(app.tabs()).toHaveLength(1)
    const { setActualPlan } = app.api
    vi.mocked(setActualPlan).mockClear()
    await app.command('toggleActualPlan')
    expect(setActualPlan).toHaveBeenCalledExactlyOnceWith(true)
    expect(app.button('Actual Plan').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('Include Actual Execution Plan', () => {
  it('is said when it is turned on and off, by which someone who does not see its button knows', async () => {
    const app = await startPage()
    const announced = (): string => app.one('.status-bar [role="status"]').textContent!
    await app.press('m', { ctrlKey: true, code: 'KeyM' })
    expect(announced()).toBe('Actual plans are on: each query you execute also shows its plan.')
    await app.press('m', { ctrlKey: true, code: 'KeyM' })
    expect(announced()).toBe('Actual plans are off.')
    expect(app.notice()?.error).toBe(false)
  })
})
