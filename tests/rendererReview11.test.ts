// A database file that finishes opening after the user has chosen another database for the query
// window, a file the app is launched with that the last session left open read-only, database
// names that differ only in the case of a letter other than A to Z, Format with a column block or
// several selections, and a save the app is stopped in the middle of.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachResult, FormatResult } from '../src/shared/protocol'
import { endSave, incompleteTabFile, initialState, reducer, refreshableFile, saveSql, saveTabs, startSave } from '../src/renderer/src/state'
import type { AppState, QueryTab, TabFile } from '../src/renderer/src/state'
import { databaseSwitches } from '../src/renderer/src/switches'
import type { SwitchResult } from '../src/renderer/src/switches'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))
// What formatting is tried with is the editor module's own, which needs no more of Monaco than this.
vi.mock('monaco-editor/editor/editor.api.js', () => ({
  editor: { EndOfLinePreference: { LF: 1 } },
  languages: { CompletionItemKind: {} }
}))
vi.mock('monaco-editor/features/register.all.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/sql/register.js', () => ({}))
vi.mock('monaco-editor/editor/editor.worker.js?worker', () => ({ default: class {} }))

const page = { queryWorkshop: { platform: 'win32', onEngineExited: () => undefined }, addEventListener: () => undefined }

type App = typeof import('../src/renderer/src/App')
let app: App
beforeAll(async () => {
  // The page module looks at the platform, and the engine client listens for its port, as they load.
  vi.stubGlobal('window', page)
  app = await import('../src/renderer/src/App')
})

const stored = new Map<string, string>()
let ids = 0
beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', page)
})
afterEach(() => void vi.unstubAllGlobals())

/** A switch whose answer the test gives when it likes. */
function heldSwitch(): { send: () => Promise<SwitchResult>; answer(result: SwitchResult): void } {
  let answer: (result: SwitchResult) => void = () => undefined
  const answered = new Promise<SwitchResult>((resolve) => (answer = resolve))
  return { send: () => answered, answer: (result) => answer(result) }
}

/** Lets every promise that can settle do so. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })

describe('the choices of a query window\'s database', () => {
  it('are seen to have been made since a mark, whether a switch was begun or another mark taken', async () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    expect(switches.chosenSince('q', mark)).toBe(false)
    // A mark takes no switch, and leaves the window as it is.
    expect(switches.pending('q')).toBe(false)
    // A switch of another window is not a choice for this one.
    const other = heldSwitch()
    void switches.begin('other', 'sales', other.send)
    expect(switches.chosenSince('q', mark)).toBe(false)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    expect(switches.chosenSince('q', mark)).toBe(true)
    // Still so once the switch is over.
    sales.answer({ name: 'sales' })
    await settle()
    expect(switches.pending('q')).toBe(false)
    expect(switches.chosenSince('q', mark)).toBe(true)
    // Of two files opened for the window, the one asked for last is the one chosen.
    const first = switches.mark('q')
    const second = switches.mark('q')
    expect(switches.chosenSince('q', first)).toBe(true)
    expect(switches.chosenSince('q', second)).toBe(false)
  })

  it('are seen to have changed once the window is closed', () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    switches.close('q')
    expect(switches.chosenSince('q', mark)).toBe(true)
  })
})

describe('a database file that finishes opening', () => {
  const idle = { chosenSince: false, waiting: false }

  /** What the page asks once the file is open, as it asks it. */
  const decide = (switches: ReturnType<typeof databaseSwitches>, mark: number, current: QueryTab, waiting = false): boolean =>
    app.movesToOpened(current, { chosenSince: switches.chosenSince('q', mark), waiting })

  it('puts the query window it was opened from in it when nothing has changed there meanwhile', () => {
    expect(app.movesToOpened(tab(), idle)).toBe(true)
  })

  it('leaves the window where the user put it after asking for the file, and a run waiting on it runs there', async () => {
    // The window is in memory; a large file is asked for, and while it opens the user picks sales
    // and presses F5. The engine answers the file first, as it does its work on databases in turn.
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const waited = switches.settled('q')
    // Moved, the window would have a switch to the file's database after the one to sales, and
    // the run would wait for it too and run there.
    expect(decide(switches, mark, tab(), true)).toBe(false)
    sales.answer({ name: 'sales' })
    await expect(waited).resolves.toEqual({ failed: false, name: 'sales' })
    // Nor once the switch to sales is over and nothing waits: sales was chosen last.
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(false)
  })

  it('moves a window whose switch was under way when the file was asked for, once that switch is over', async () => {
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const mark = switches.mark('q')
    sales.answer({ name: 'sales' })
    await settle()
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(true)
  })

  it('moves a window whose switches chosen before the file are still to be answered, after them', async () => {
    // sales is sent, and hr is held in the page until sales is answered; then the file is asked for.
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    const hr = heldSwitch()
    const sent: string[] = []
    void switches.begin('q', 'sales', () => (sent.push('sales'), sales.send()))
    void switches.begin('q', 'hr', () => (sent.push('hr'), hr.send()))
    const mark = switches.mark('q')
    // The engine answers sales, then the file, before hr has been answered.
    sales.answer({ name: 'sales' })
    await settle()
    expect(switches.pending('q')).toBe(true)
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(true)
    // The move to the file's database goes after hr, so the window ends in the file asked for last.
    const order: string[] = []
    const move = switches.begin('q', 'big', async () => (order.push('big'), { name: 'big' }))
    void switches.settled('q').then(() => order.push('settled'))
    expect(sent).toEqual(['sales', 'hr'])
    hr.answer({ name: 'hr' })
    await expect(move).resolves.toEqual({ name: 'big' })
    await settle()
    expect(order).toEqual(['big', 'settled'])
  })

  it('moves a window whose switch chosen before the file failed, which left it where it was', async () => {
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const mark = switches.mark('q')
    sales.answer({ error: 'Catalog Error: no such database' })
    await settle()
    expect(decide(switches, mark, tab())).toBe(true)
  })

  it('does not move a window that is gone, busy or has a run waiting', () => {
    expect(app.movesToOpened(undefined, idle)).toBe(false)
    expect(app.movesToOpened(tab({ status: 'running' }), idle)).toBe(false)
    expect(app.movesToOpened(tab({ exporting: 'run' }), idle)).toBe(false)
    expect(app.movesToOpened(tab(), { ...idle, waiting: true })).toBe(false)
  })

  it('does not move a window that a USE run in it has put in another database', () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    // The run ends in sales, as the page is told before the window shows it.
    expect(app.runMovedWindow(tab(), 'sales')).toBe(true)
    switches.mark('q')
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(false)
    // A run that leaves the window where it was is no choice of its database, whatever the case of its name.
    expect(app.runMovedWindow(tab({ database: 'Sales' }), 'sales')).toBe(false)
    expect(app.runMovedWindow(undefined, 'sales')).toBe(false)
  })
})

describe('a database file the app is launched with', () => {
  const path = 'C:\\data\\sales.duckdb'
  const result = (changes: Partial<AttachResult> = {}): AttachResult => ({
    name: 'sales',
    path,
    readOnly: true,
    alreadyAttached: true,
    ...changes
  })

  it('is reopened read-write when the databases open last time had it open read-only', () => {
    expect(app.reopensReadWrite(true, 'open', result(), [])).toBe(true)
  })

  it('is not reopened when it is open read-write already, or was not open before', () => {
    expect(app.reopensReadWrite(true, 'open', result({ readOnly: false }), [])).toBe(false)
    expect(app.reopensReadWrite(true, 'open', result({ alreadyAttached: false }), [])).toBe(false)
  })

  it('is the only one reopened: File > Open Recent and Open Database leave the mode as it is', () => {
    expect(app.reopensReadWrite(false, 'open', result(), [])).toBe(false)
    expect(app.reopensReadWrite(false, 'readOnly', result(), [])).toBe(false)
  })

  it('is not reopened when the user opened it read-only, or made it so, in this session', () => {
    // By its path, as Windows spells a file name whatever its case.
    expect(app.reopensReadWrite(true, 'open', result(), ['c:\\DATA\\Sales.duckdb'])).toBe(false)
    expect(app.reopensReadWrite(true, 'open', result(), ['C:\\data\\other.duckdb'])).toBe(true)
  })

  it('is not reopened when the user asked for it read-only and found it open so already', () => {
    // The last session left it read-only, and Open Database Read-Only (or Open Recent) found it so.
    expect(app.readOnlyChoice('readOnly', result())).toBe(true)
    // Opened for the first time, it is as the user asked for it.
    expect(app.readOnlyChoice('readOnly', result({ alreadyAttached: false }))).toBe(true)
    expect(app.readOnlyChoice('open', result({ alreadyAttached: false, readOnly: false }))).toBe(false)
    // Found open as it was, with nothing asked of its mode, it says nothing of the user's choice.
    expect(app.readOnlyChoice('open', result())).toBeNull()
    expect(app.readOnlyChoice('readOnly', result({ readOnly: false }))).toBeNull()
  })

  it('keeps the files opened read-only over a reload of the page, as the engine keeps them open', () => {
    const session = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => void session.set(key, value)
    })
    expect(app.loadChosenReadOnly()).toEqual([])
    app.saveChosenReadOnly([path])
    expect(app.loadChosenReadOnly()).toEqual([path])
    expect(app.reopensReadWrite(true, 'open', result(), app.loadChosenReadOnly())).toBe(false)
    // Without anywhere to keep them, the page has none from before.
    vi.stubGlobal('sessionStorage', undefined)
    expect(app.loadChosenReadOnly()).toEqual([])
    expect(() => app.saveChosenReadOnly([path])).not.toThrow()
  })

  it('says that it was reopened read-write', () => {
    const now = result({ readOnly: false })
    expect(app.attachNotice(path, now, { name: 'sales' }, { reopened: true })).toEqual({
      text: '"sales" was open read-only, and is now open read-write.',
      error: false
    })
  })

  it('says, as a problem, that it could not be reopened read-write, and why', () => {
    const error = 'IO Error: Could not set lock on file\nConflicting lock is held'
    expect(app.attachNotice(path, result(), { name: 'sales' }, { error })).toEqual({
      text: '"sales" is already open (read-only), and could not be reopened read-write: IO Error: Could not set lock on file',
      detail: `${path}\n${error}`,
      error: true
    })
    // The window that could not be moved is in the detail too.
    const notice = app.attachNotice(path, result(), { error: 'No.' }, { error })
    expect(notice.detail).toBe(`${path}\n${error}\nNo.`)
  })
})

describe('database names that differ only in the case of a letter other than A to Z', () => {
  it('are two databases to the database box, which shows the one the window is in', () => {
    // DuckDB lets "Äpfel" and "äpfel" be two databases; toLowerCase took the second for the first.
    expect(app.databaseChoices(['memory', 'Äpfel', 'äpfel'], 'äpfel')).toEqual({
      names: ['memory', 'Äpfel', 'äpfel'],
      value: 'äpfel'
    })
    // One that differs from a listed one only in A to Z is that one.
    expect(app.databaseChoices(['memory', 'Äpfel'], 'ÄPFEL')).toEqual({ names: ['memory', 'Äpfel'], value: 'Äpfel' })
    // And one that is not listed is shown as it is, not as another database.
    expect(app.databaseChoices(['memory', 'Äpfel'], 'äpfel')).toEqual({ names: ['äpfel', 'memory', 'Äpfel'], value: 'äpfel' })
  })

  it('are two databases when one is detached: only the windows in it are moved', () => {
    let state = initialState()
    state = reducer(state, { type: 'newTab', id: 'upper', database: 'Äpfel' })
    state = reducer(state, { type: 'newTab', id: 'shouted', database: 'ÄPFEL' })
    state = reducer(state, { type: 'newTab', id: 'lower', database: 'äpfel' })
    state = reducer(state, { type: 'databaseDetached', name: 'Äpfel', home: 'memory' })
    const databases = Object.fromEntries(state.tabs.map((t) => [t.id, t.database]))
    expect(databases).toMatchObject({ upper: 'memory', shouted: 'memory', lower: 'äpfel' })
  })
})

type EditorModule = typeof import('../src/renderer/src/components/Editor')
let editorModule: EditorModule
beforeAll(async () => {
  vi.stubGlobal('self', {})
  editorModule = await vi.importActual<EditorModule>('../src/renderer/src/components/Editor')
})

interface Range {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}
const range = (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number): Range => ({
  startLineNumber,
  startColumn,
  endLineNumber,
  endColumn
})

/** As much of a text model as formatting reads, over `text`. */
function model(text: string) {
  const lines = text.split('\n')
  const offset = (line: number, column: number): number =>
    lines.slice(0, line - 1).reduce((sum, each) => sum + each.length + 1, 0) + column - 1
  return {
    getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
    getValueInRange: (r: Range) => text.slice(offset(r.startLineNumber, r.startColumn), offset(r.endLineNumber, r.endColumn)),
    isDisposed: () => false
  }
}

/** A formatter that upper-cases what parses, and says a line that ends in a comma does not. */
function formatter() {
  const asked: string[] = []
  const outcomes: { changed: boolean; problems: string[] }[] = []
  return {
    asked,
    outcomes,
    formatSql: async (sql: string): Promise<FormatResult> => {
      asked.push(sql)
      return /,$/.test(sql) ? { sql, problems: ['Parser Error: syntax error at end of input'] } : { sql: sql.toUpperCase(), problems: [] }
    },
    onFormatted: (outcome: { changed: boolean; problems: string[] }) => void outcomes.push(outcome)
  }
}

const going = { isCancellationRequested: false }

describe('Format with a column block or several selections', () => {
  const script = 'select a,\n       b\nfrom t\n\nselect 1,\nselect 2'

  it('formats the lines of a column block as one piece, and says how it went once', async () => {
    const format = formatter()
    // A block two columns wide down the first three lines, as Shift+Alt+drag makes, is three selections.
    const box = [range(1, 1, 1, 3), range(2, 1, 2, 3), range(3, 1, 3, 3)]
    const edits = await editorModule.formatSelections(model(script), box, going, format)
    expect(format.asked).toEqual(['select a,\n       b\nfrom t'])
    expect(edits).toEqual([{ range: range(1, 1, 3, 7), text: 'SELECT A,\n       B\nFROM T' }])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
  })

  it('formats selections apart from each other each on its own, and says what happened to all of them', async () => {
    const format = formatter()
    const edits = await editorModule.formatSelections(model(script), [range(6, 1, 6, 9), range(1, 3, 3, 2)], going, format)
    expect(format.asked).toEqual(['select a,\n       b\nfrom t', 'select 2'])
    expect(edits).toEqual([
      { range: range(1, 1, 3, 7), text: 'SELECT A,\n       B\nFROM T' },
      { range: range(6, 1, 6, 9), text: 'SELECT 2' }
    ])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
    // A piece that does not parse is not hidden by the outcome of the one after it.
    const again = formatter()
    await editorModule.formatSelections(model(script), [range(5, 1, 5, 4), range(6, 1, 6, 4)], going, again)
    // Lines next to each other are one piece, as a column block's are.
    expect(again.asked).toEqual(['select 1,\nselect 2'])
    const apart = formatter()
    await editorModule.formatSelections(model(script), [range(5, 1, 5, 4), range(3, 1, 3, 3)], going, apart)
    expect(apart.outcomes).toEqual([{ changed: true, problems: ['Line 5: Parser Error: syntax error at end of input'] }])
  })

  it('leaves a piece that starts inside a string alone, and formats the others', async () => {
    const format = formatter()
    const text = "select 'a\nb'\n\nselect 3"
    const edits = await editorModule.formatSelections(model(text), [range(2, 1, 2, 2), range(4, 1, 4, 2)], going, format)
    expect(format.asked).toEqual(['select 3'])
    expect(edits).toEqual([{ range: range(4, 1, 4, 9), text: 'SELECT 3' }])
    expect(format.outcomes).toEqual([
      { changed: true, problems: ['Line 2: The selection starts or ends inside a string or comment.'] }
    ])
  })

  it('says nothing, and changes nothing, when the text changed while it was being formatted', async () => {
    const format = formatter()
    const edits = await editorModule.formatSelections(model(script), [range(1, 1, 3, 2)], { isCancellationRequested: true }, format)
    expect(edits).toEqual([])
    expect(format.outcomes).toEqual([])
  })

  it('formats every selection that has text in it, also when the cursor is elsewhere, and the script when none has', () => {
    const cursor = range(1, 1, 1, 1)
    const selected = range(5, 1, 8, 3)
    // The cursor is the first selection, and the lines were selected with Alt+drag after it.
    expect(editorModule.formatTarget([cursor, selected])).toEqual([selected])
    expect(editorModule.formatTarget([cursor, range(4, 2, 4, 2)])).toBe('document')
    // A cursor on the line just before the selected lines is beside them, not a part of them.
    expect(editorModule.formatTarget([range(4, 1, 4, 1), selected])).toEqual([selected])
  })

  it('formats a column block drawn over a blank line as one piece, as the statement it is', async () => {
    const text = 'select a,\n\nfrom t\n\nselect 2'
    // Shift+Alt+drag from the start of line 1 to line 3 puts an empty cursor on the blank line between.
    const box = [range(1, 1, 1, 4), range(2, 1, 2, 1), range(3, 1, 3, 4)]
    const target = editorModule.formatTarget(box)
    expect(target).toEqual(box)
    const format = formatter()
    // Monaco's Format Selection hands the blank line's cursor over as the whole of its (empty) line.
    const edits = await editorModule.formatSelections(model(text), target as Range[], going, format)
    expect(format.asked).toEqual(['select a,\n\nfrom t'])
    expect(edits).toEqual([{ range: range(1, 1, 3, 7), text: 'SELECT A,\n\nFROM T' }])
    expect(format.outcomes).toEqual([{ changed: true, problems: [] }])
    // A cursor left on a line apart from the block is still let go.
    expect(editorModule.formatTarget([range(5, 3, 5, 3), ...box])).toEqual(box)
  })
})

describe('a save the app is stopped in the middle of', () => {
  const file: TabFile = { path: 'C:\\scripts\\big.sql', encoding: 'utf8', stamp: { mtimeMs: 1, size: 10 } }
  /** One query window, on `file`, with no changes of its own, and its text kept. */
  const onFile = (): AppState => {
    stored.clear()
    const state = { ...initialState(), tabs: [tab({ id: 'q', file })], activeId: 'q' }
    saveSql('q', 'select 1')
    saveTabs(state)
    return state
  }
  /** The query window as the next launch brings it back. */
  const relaunched = (): QueryTab => initialState().tabs.find((t) => t.id === 'q')!

  it('leaves the window keeping its text at the next launch, with changes, and the next save asking first', () => {
    const state = onFile()
    expect(refreshableFile(relaunched())).toEqual(file)
    startSave(state, 'q', file.path)
    // The app is stopped here: the next launch reads what was kept.
    const back = relaunched()
    // Its stamp is from before the stopped save, which the next save's question says.
    expect(back.file).toEqual({ ...file, incomplete: true, unfinished: true })
    expect(back.dirty).toBe(true)
    // Not shown the file as it is now, which may hold only part of the text.
    expect(refreshableFile(back)).toBeNull()
    endSave(state, 'q')
  })

  it('says, at each launch until a save succeeds, that a save of its own may be what changed the file', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    endSave({ ...state, tabs: [relaunched()] }, 'q')
    // Kept again as the next launch has it, and brought back once more.
    saveTabs({ ...state, tabs: [relaunched()] })
    expect(relaunched().file).toEqual({ ...file, incomplete: true, unfinished: true })
    // A save that fails again, where the file can be looked at, knows the file as it is now.
    const failed = incompleteTabFile(relaunched().file!, { mtimeMs: 5, size: 6 })
    expect(failed).toEqual({ ...file, stamp: { mtimeMs: 5, size: 6 }, incomplete: true })
    // And one where it cannot keeps the stamp from before, as the stopped one did.
    expect(incompleteTabFile(file, undefined)).toEqual({ ...file, incomplete: true, unfinished: true })
  })

  it('is still noted when the list of windows is kept again while the file is written', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    saveTabs(reducer(state, { type: 'newTab', id: 'other' }))
    expect(relaunched().file?.incomplete).toBe(true)
    endSave(state, 'q')
  })

  it('keeps the window from being shown the file while the file is written', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    expect(refreshableFile(state.tabs[0])).toBeNull()
    endSave(state, 'q')
    expect(refreshableFile(state.tabs[0])).toEqual(file)
  })

  it('is no longer noted once it is over, as the save left the file', () => {
    const state = onFile()
    startSave(state, 'q', file.path)
    const saved: TabFile = { ...file, stamp: { mtimeMs: 2, size: 12 } }
    endSave(state, 'q', saved)
    expect(relaunched().file).toEqual(saved)
    expect(relaunched().dirty).toBe(false)
    // A save that left the file incomplete is known as one, although the state did not have that yet.
    startSave(state, 'q', file.path)
    endSave(state, 'q', incompleteTabFile(file, { mtimeMs: 3, size: 4 }))
    expect(relaunched().file).toEqual({ ...file, stamp: { mtimeMs: 3, size: 4 }, incomplete: true })
    // And one that wrote nothing leaves the window as it was.
    const clean = onFile()
    startSave(clean, 'q', file.path)
    endSave(clean, 'q')
    expect(relaunched().file).toEqual(file)
    expect(relaunched().dirty).toBe(false)
  })

  it('leaves the window\'s own file alone when it saves to another file', () => {
    const state = onFile()
    startSave(state, 'q', 'C:\\scripts\\copy.sql')
    expect(relaunched().file).toEqual(file)
    endSave(state, 'q')
    // By the path as Windows spells it, whatever the case.
    startSave(state, 'q', 'c:\\SCRIPTS\\big.sql')
    expect(relaunched().file?.incomplete).toBe(true)
    endSave(state, 'q')
  })
})
