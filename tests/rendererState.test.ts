// How the page's state follows a run, and what it brings back from the last session.
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StatusBar } from '../src/renderer/src/components/StatusBar'
import { dialogsClosed } from '../src/renderer/src/dialogs'
import { keptConnections, strayTabs } from '../src/renderer/src/state/closing'
import { reducer } from '../src/renderer/src/state/reducer'
import {
  initialState,
  loadDatabases,
  loadSql,
  saveDatabases,
  saveSql,
  saveTabs,
  sqlStorage,
  stageSql,
  unstageSql
} from '../src/renderer/src/state/storage'
import type { AppState, UnavailableDatabase } from '../src/renderer/src/state/model'
import type { CatalogDatabase, EngineEvent } from '../src/shared/protocol'

const stored = new Map<string, string>()
/** Keys that storage has no room for. */
let full: (key: string) => boolean = () => false

beforeEach(() => {
  stored.clear()
  full = () => false
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      stored.set(key, value)
    },
    removeItem: (key: string) => void stored.delete(key)
  })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => {
  sqlStorage.onFull = null
  vi.unstubAllGlobals()
})

const engine = (state: AppState, event: EngineEvent, now = 0): AppState => reducer(state, { type: 'engine', event, now })
const started = (state: AppState, runId: string, now = 0): AppState =>
  reducer(state, { type: 'runStarted', tabId: 'first', runId, now })
const of = (runId: string): { tabId: string; runId: string } => ({ tabId: 'first', runId })
const column = { name: 'n', type: 'BIGINT', align: 'right' as const }

/** A run that has sent the start of one result and `rows` of its rows. */
function withResult(runId: string, rows: number): AppState {
  let state = started(initialState(), runId)
  state = engine(state, { ...of(runId), type: 'resultStart', resultId: 0, columns: [column] })
  return engine(state, { ...of(runId), type: 'rows', resultId: 0, rows: Array.from({ length: rows }, (_, n) => [n]) })
}

describe('a run', () => {
  it('starts with nothing of the run before it', () => {
    let state = withResult('one', 2)
    state = engine(state, { ...of('one'), type: 'message', severity: 'info', text: '(2 rows)' })
    state = reducer(state, { type: 'notice', notice: { text: 'Saved.', error: false } })
    state = reducer(state, { type: 'toggleResults' })
    state = started(state, 'two', 50)
    expect(state.tabs[0]).toMatchObject({ runId: 'two', status: 'running', results: [], messages: [], plans: [], startedAt: 50, elapsedMs: null })
    expect(state.notice).toBeNull()
    expect(state.resultsVisible).toBe(true)
  })

  it('counts the rows as they arrive and takes the final count from the engine', () => {
    let state = withResult('one', 3)
    expect(state.tabs[0].results).toMatchObject([{ key: 'one:0', rowCount: 3, done: false, truncated: false }])
    state = engine(state, { ...of('one'), type: 'rows', resultId: 0, rows: [[3], [4]] })
    expect(state.tabs[0].results[0].rowCount).toBe(5)
    state = engine(state, { ...of('one'), type: 'resultEnd', resultId: 0, rowCount: 5, truncated: false })
    expect(state.tabs[0].results).toMatchObject([{ rowCount: 5, done: true, truncated: false }])
  })

  it('knows a result that was cut off at the row limit', () => {
    const state = engine(withResult('one', 3), { ...of('one'), type: 'resultEnd', resultId: 0, rowCount: 3, truncated: true })
    expect(state.tabs[0].results).toMatchObject([{ rowCount: 3, done: true, truncated: true }])
    expect(state.tabs[0].results[0].partial).toBeUndefined()
    // One that ended short because its query was stopped is marked, so that saving it can say so.
    const stopped = engine(withResult('one', 3), { ...of('one'), type: 'resultEnd', resultId: 0, rowCount: 3, truncated: false, partial: true })
    expect(stopped.tabs[0].results).toMatchObject([{ rowCount: 3, done: true, truncated: false, partial: true }])
  })

  it('says by name which query window has the transaction that a change ran into', () => {
    let state = reducer(started(initialState(), 'one'), { type: 'newTab', id: 'second' })
    const [first, second] = state.tabs
    const text = 'TransactionContext Error: Conflict on update!'
    state = engine(state, { ...of('one'), type: 'message', severity: 'error', text, conflict: { tabIds: ['second'], own: false } })
    expect(first.id).toBe(of('one').tabId)
    expect(state.tabs[0].messages[0].text).toContain(`${text}\n\nHint: another transaction`)
    expect(state.tabs[0].messages[0].text).toContain(`${second.title} has a transaction open`)
  })

  it('knows that there was no statement in it, which is no news in another window, until the next run', () => {
    let state = reducer(started(initialState(), 'one'), { type: 'newTab', id: 'second' })
    state = engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'memory', nothing: 'Nothing was run.' })
    expect(state.tabs[0]).toMatchObject({ nothing: 'Nothing was run.', unseen: undefined, pane: 'messages' })
    expect(started(state, 'two').tabs[0].nothing).toBeUndefined()
  })

  it('ignores what a run the tab no longer shows still sends', () => {
    const state = started(withResult('one', 2), 'two')
    const late: EngineEvent[] = [
      { ...of('one'), type: 'resultStart', resultId: 1, columns: [column] },
      { ...of('one'), type: 'rows', resultId: 0, rows: [[9]] },
      { ...of('one'), type: 'resultEnd', resultId: 0, rowCount: 3, truncated: true },
      { ...of('one'), type: 'message', severity: 'error', text: 'Interrupted.' },
      { ...of('one'), type: 'runEnd', status: 'cancelled', elapsedMs: 9, database: 'other', transaction: true }
    ]
    for (const event of late) expect(engine(state, event).tabs[0]).toBe(state.tabs[0])
  })

  it('ignores what arrives for it once it has ended', () => {
    let state = withResult('one', 2)
    state = engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 4, database: 'memory' })
    expect(state.tabs[0]).toMatchObject({ status: 'ok', elapsedMs: 4 })
    const after = engine(state, { ...of('one'), type: 'rows', resultId: 0, rows: [[9]] })
    expect(after.tabs[0]).toBe(state.tabs[0])
  })

  it('ignores events for a tab that was closed', () => {
    const state = started(initialState(), 'one')
    const after = engine(state, { tabId: 'gone', runId: 'one', type: 'message', severity: 'info', text: 'late' })
    expect(after.tabs).toEqual(state.tabs)
  })

  it('leaves the tab in the database the script ended in', () => {
    let state = started(initialState(), 'one')
    state = engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'sales' })
    expect(state.tabs[0].database).toBe('sales')
  })

  it('shows Messages when it failed or made no grid, and the grid otherwise', () => {
    const ended = (state: AppState, status: 'ok' | 'error'): AppState =>
      engine(state, { ...of('one'), type: 'runEnd', status, elapsedMs: 1, database: 'memory' })
    expect(ended(started(initialState(), 'one'), 'ok').tabs[0].pane).toBe('messages')
    expect(ended(withResult('one', 1), 'ok').tabs[0].pane).toBe('results')
    expect(ended(withResult('one', 1), 'error').tabs[0].pane).toBe('messages')
  })
})

describe('a run of nothing but EXPLAIN', () => {
  it('ends in Messages, which has its plan in lines, and one with a grid beside it does not', () => {
    const ended = (...explained: boolean[]): AppState => {
      let state = started(initialState(), 'one')
      explained.forEach((plan, resultId) => {
        state = engine(state, { ...of('one'), type: 'resultStart', resultId, columns: [column], ...(plan ? { explained: true } : {}) })
        state = engine(state, { ...of('one'), type: 'resultEnd', resultId, rowCount: 1, truncated: false })
      })
      state = engine(state, { ...of('one'), type: 'message', severity: 'info', text: 'a plan', drawn: true })
      return engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'memory' })
    }
    expect(ended(true, true).tabs[0]).toMatchObject({ pane: 'messages', messages: [{ text: 'a plan', drawn: true }] })
    expect(ended(true, false).tabs[0].pane).toBe('results')
  })
})

describe('the engine stopping', () => {
  const stopped: EngineEvent = { type: 'fatal', text: 'The database engine stopped unexpectedly. Run a query to restart it.' }

  it('ends a running query as failed, with what it had so far and the reason', () => {
    let state = withResult('one', 2)
    state = reducer(state, { type: 'newTab', id: 'second' })
    state = engine(state, { type: 'ready', duckdbVersion: 'v1', database: 'memory' })
    state = engine(state, { type: 'catalog', catalog: [{ name: 'memory', path: null, readOnly: false, objects: [], macros: [] }] })
    state = engine(state, stopped, 70)

    expect(state.engine.state).toBe('failed')
    expect(state.catalog).toEqual([])
    expect(state.tabs[0]).toMatchObject({
      status: 'error',
      elapsedMs: 70,
      pane: 'messages',
      messages: [{ severity: 'error', text: stopped.text }],
      // The rows that arrived stay, and nothing waits for more of them. They are not all of
      // the result, which saving them has to say.
      results: [{ rowCount: 2, done: true, partial: true }]
    })
  })

  it('says no more of what is gone where it never opened, or nothing was in memory', () => {
    const none = engine(initialState(), { type: 'fatal', text: 'It did not start.' })
    expect(none.tabs[0]).toMatchObject({ status: 'idle', messages: [{ text: 'It did not start.' }] })
    expect(none.tabs[0].stopped).toBeUndefined()
    const state = engine(initialState(), { ...stopped, stopped: true })
    expect(state.tabs[0]).toMatchObject({ status: 'error', stopped: true, messages: [{ text: stopped.text }] })
  })

  it('names ten of what was only in memory, and says how many more there were', () => {
    const objects = Array.from({ length: 12 }, (_, n) => ({ schema: 'main', name: `t${n}`, kind: 'table' as const, columns: [] }))
    let state = engine(initialState(), { type: 'ready', duckdbVersion: 'v1', database: 'memory' })
    state = engine(state, { type: 'catalog', catalog: [{ name: 'memory', path: null, readOnly: false, objects: [], macros: [] }, { name: 'scratch', path: null, readOnly: false, objects, macros: [] }] })
    state = engine(state, { ...stopped, stopped: true })
    const names = objects.slice(0, 10).map(({ name }) => `scratch.${name}`)
    expect(state.tabs[0].messages.at(-1)!.text).toBe(`These were only in memory and are gone: ${names.join(', ')} and 2 more.`)
  })

  it('leaves a result that had all its rows as it was', () => {
    let state = withResult('one', 2)
    state = engine(state, { ...of('one'), type: 'resultEnd', resultId: 0, rowCount: 2, truncated: false })
    state = engine(state, { ...of('one'), type: 'resultStart', resultId: 1, columns: [column] })
    state = engine(state, stopped, 70)
    expect(state.tabs[0].results).toMatchObject([{ resultId: 0, done: true }, { resultId: 1, done: true, partial: true }])
    expect(state.tabs[0].results[0].partial).toBeUndefined()
  })

  it('tells the tab in front and leaves the other idle ones as they were', () => {
    let state = started(initialState(), 'one')
    state = engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 3, database: 'memory' })
    state = reducer(state, { type: 'newTab', id: 'second' })
    const after = engine(state, stopped, 70)
    expect(after.tabs[0]).toBe(state.tabs[0])
    expect(after.tabs[1]).toMatchObject({ status: 'idle', elapsedMs: null, pane: 'messages', messages: [{ severity: 'error', text: stopped.text }] })
  })

  it('lets nothing more of the interrupted run in, and a new run start', () => {
    let state = engine(withResult('one', 2), stopped, 70)
    const late = engine(state, { ...of('one'), type: 'rows', resultId: 0, rows: [[9]] })
    expect(late.tabs[0]).toBe(state.tabs[0])
    state = engine(started(state, 'two', 80), { type: 'ready', duckdbVersion: 'v1', database: 'memory' })
    expect(state.engine.state).toBe('ready')
    expect(state.tabs[0]).toMatchObject({ runId: 'two', status: 'running', messages: [], results: [] })
  })
})

describe('a page that connects to an engine that was already running', () => {
  const told = (state: AppState, ...tabIds: string[]): AppState => engine(state, { type: 'transactions', tabIds })
  const open = (state: AppState): boolean[] => state.tabs.map((tab) => tab.transaction)

  it('learns which of its query windows are inside a transaction', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'second' })
    expect(open(state)).toEqual([false, false])
    // One the page has no window for is not its to note.
    expect(open(told(state, 'second', 'gone'))).toEqual([false, true])
  })

  it('goes by the end of a run in a window that has run something since', () => {
    let state = reducer(initialState(), { type: 'newTab', id: 'second' })
    // The first has committed meanwhile, and the second is in the middle of a run that will say.
    state = started(state, 'commit')
    state = engine(state, { ...of('commit'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'memory', transaction: false })
    state = reducer(state, { type: 'runStarted', tabId: 'second', runId: 'busy', now: 0 })
    expect(open(told(state, 'first', 'second'))).toEqual([false, false])
  })

  it('learns which database each of its query windows is in', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'second' })
    const databases = [
      { tabId: 'second', database: 'other' },
      { tabId: 'gone', database: 'other' }
    ]
    expect(engine(state, { type: 'tabDatabases', databases }).tabs.map((tab) => tab.database)).toEqual(['memory', 'other'])
  })

  it('goes by the end of a run for the database of a window that has run something since', () => {
    let state = started(initialState(), 'use')
    state = engine(state, { ...of('use'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'third' })
    const told = engine(state, { type: 'tabDatabases', databases: [{ tabId: state.tabs[0].id, database: 'other' }] })
    expect(told.tabs[0].database).toBe('third')
  })

  it('finds the connections of windows that did not come back', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'second' })
    expect(strayTabs(state.tabs, ['second', 'gone', 'first'], new Set())).toEqual(['gone'])
    expect(strayTabs(state.tabs, [], new Set())).toEqual([])
  })
})

describe('connections left from before a reload', () => {
  it('closes those of windows that did not come back, transaction or not', () => {
    const state = reducer(initialState(), { type: 'newTab', id: 'restored' })
    // 'opened' was opened and sent a run so recently that the state does not have it yet.
    const tabIds = ['first', 'restored', 'opened', 'lost']
    expect(strayTabs(state.tabs, tabIds, new Set(['opened']))).toEqual(['lost'])
  })

  it('looks at every connection the engine kept, not only those inside a transaction', () => {
    // A window that only made a temporary table is in no transaction, and is named only here.
    expect(keptConnections({ type: 'tabDatabases', databases: [{ tabId: 'lost', database: 'memory' }] })).toEqual(['lost'])
    expect(keptConnections({ type: 'transactions', tabIds: ['lost'] })).toEqual(['lost'])
    expect(keptConnections({ type: 'catalog', catalog: [] })).toEqual([])
  })

  it('does not close one twice when both lists name it', () => {
    const state = initialState()
    const addressed = new Set<string>()
    const closed: string[] = []
    // What the page does with each list: closing a window counts as asking the engine about it.
    for (const tabIds of [['first', 'lost'], ['lost']]) {
      for (const tabId of strayTabs(state.tabs, tabIds, addressed)) {
        closed.push(tabId)
        addressed.add(tabId)
      }
    }
    expect(closed).toEqual(['lost'])
  })
})

describe('Tab moving out of the editor', () => {
  const bar = (state: AppState): string =>
    renderToStaticMarkup(
      createElement(StatusBar, { engine: state.engine, tab: state.tabs[0], notice: state.notice, tabMovesFocus: state.tabMovesFocus })
    )

  it('is said in the status bar until it is turned off, whatever else is said there', () => {
    let state = initialState()
    expect(bar(state)).not.toContain('Tab moves focus')

    state = reducer(state, { type: 'tabMovesFocus', on: true })
    expect(state.notice).toEqual({ text: expect.stringContaining('Tab now moves out of the editor'), error: false, stays: true })
    expect(bar(state)).toContain('Tab moves focus')

    // Each of these clears or replaces what the bar said before.
    state = started(state, 'one')
    state = engine(state, { ...of('one'), type: 'runEnd', status: 'ok', elapsedMs: 1, database: 'memory' })
    state = reducer(state, { type: 'newTab', id: 'second' })
    state = reducer(state, { type: 'activate', id: 'first' })
    state = reducer(state, { type: 'closeTab', id: 'second', replacementId: 'third' })
    state = reducer(state, { type: 'notice', notice: { text: 'Formatted.', error: false } })
    expect(state.tabMovesFocus).toBe(true)
    expect(bar(state)).toContain('Formatted.')
    expect(bar(state)).toContain('Tab moves focus')

    state = reducer(state, { type: 'tabMovesFocus', on: false })
    expect(state.notice).toEqual({ text: 'Tab indents again and takes a suggestion.', error: false })
    expect(bar(state)).not.toContain('Tab moves focus')
    // Off right after on: what was said of the one is not true any more.
    state = reducer(state, { type: 'tabMovesFocus', on: true })
    state = reducer(state, { type: 'tabMovesFocus', on: false })
    expect(state.notice?.text).toBe('Tab indents again and takes a suggestion.')
  })

  it.each([
    { text: 'Not formatted: line 2: syntax error.', detail: 'All of it.', error: true },
    { text: 'All of it is in one column.', query: 'select 1', error: false, stays: true as const }
  ])('leaves what the user is on the way to read: $text', (notice) => {
    let state = reducer(initialState(), { type: 'notice', notice })
    for (const on of [true, false]) {
      state = reducer(state, { type: 'tabMovesFocus', on })
      expect(state.notice).toEqual(notice)
      expect(state.tabMovesFocus).toBe(on)
    }
  })
})

describe('waiting for a dialog to be closed', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('is over at once when none is open', async () => {
    let done = false
    void dialogsClosed(() => false).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
  })

  it('lasts until the dialog is closed, and what waits behind it keeps its order', async () => {
    let open = true
    const opened: string[] = []
    // As files to open take their turns: each waits for the dialog, then for the one before it.
    let turn = Promise.resolve()
    for (const path of ['a.sql', 'b.sql']) {
      turn = turn.then(async () => {
        await dialogsClosed(() => open, 200)
        opened.push(path)
      })
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(opened).toEqual([])
    open = false
    await vi.advanceTimersByTimeAsync(200)
    expect(opened).toEqual(['a.sql', 'b.sql'])
  })
})

describe('query windows kept from the last session', () => {
  const file = { path: 'C:\\work\\report.sql', encoding: 'utf8' as const }
  /** Saves a session of the first window, one on a file and one more unsaved query. */
  const session = (): void => {
    let state = reducer(initialState(), { type: 'newTab', id: 'report', file })
    state = reducer(state, { type: 'newTab', id: 'scratch', database: 'sales' })
    state = reducer(state, { type: 'tabDirty', tabId: 'report', dirty: true })
    saveTabs(reducer(state, { type: 'activate', id: 'report' }))
  }
  const ids = (): string[] => initialState().tabs.map((tab) => tab.id)

  it('come back with their file, database and unsaved changes, and nothing of their runs', () => {
    saveSql('report', 'select 1;')
    session()
    const state = initialState()
    expect(ids()).toEqual(['first', 'report', 'scratch'])
    expect(state.activeId).toBe('report')
    expect(state.nextNumber).toBe(3)
    expect(state.tabs[1]).toMatchObject({ title: 'report.sql', file, dirty: true, status: 'idle', runId: null, results: [] })
    expect(state.tabs[2]).toMatchObject({ title: 'SQLQuery2.sql', file: null, dirty: false, database: 'sales' })
  })

  it('leave out a window on a file whose text was not kept, so a save cannot empty the file', () => {
    session()
    expect(ids()).toEqual(['first', 'scratch'])
    // The window that was in front is gone: the first one is.
    expect(initialState().activeId).toBe('first')
  })

  it('leave out a window on a file whose text did not fit in storage', () => {
    saveSql('report', 'select 1;')
    full = (key) => key === 'queryworkshop.sql.report'
    expect(saveSql('report', 'x'.repeat(100))).toBe(false)
    session()
    expect(ids()).toEqual(['first', 'scratch'])
  })

  it('keep a window on a file whose kept text is empty', () => {
    saveSql('report', '')
    session()
    expect(ids()).toEqual(['first', 'report', 'scratch'])
  })

  it('start with one new query when nothing was kept or it cannot be read', () => {
    const fresh = { tabs: [{ id: 'first', title: 'SQLQuery1.sql', file: null, dirty: false }], activeId: 'first', nextNumber: 2 }
    expect(initialState()).toMatchObject(fresh)
    for (const kept of ['{not json', 'null', '7', '{"tabs":7}', '{"tabs":[]}', '{"tabs":[null,{"id":7,"title":"a"},{"id":"a"}]}']) {
      stored.set('queryworkshop.tabs', kept)
      expect(initialState(), kept).toMatchObject(fresh)
    }
  })

  it('start with one new query when the only window kept was on a file without its text', () => {
    stored.set('queryworkshop.tabs', JSON.stringify({ tabs: [{ id: 'report', title: 'report.sql', file }], activeId: 'report' }))
    expect(initialState()).toMatchObject({ tabs: [{ id: 'first', file: null }], activeId: 'first', nextNumber: 2 })
  })

  it('make do with what is right in a list that is partly wrong', () => {
    stored.set(
      'queryworkshop.tabs',
      JSON.stringify({
        tabs: [
          { id: 'a', title: 'SQLQuery4.sql', database: 7, dirty: 'yes', file: { path: 'C:\\work\\a.sql', encoding: 'latin1' } },
          { title: 'no id' },
          { id: 'b', title: 'SQLQuery5.sql' }
        ],
        activeId: 'closed',
        nextNumber: 'six'
      })
    )
    const state = initialState()
    // A file in an encoding that is not known is not a file to save over.
    expect(state.tabs).toMatchObject([
      { id: 'a', title: 'SQLQuery4.sql', database: 'memory', dirty: false, file: null },
      { id: 'b', title: 'SQLQuery5.sql', database: 'memory', file: null }
    ])
    expect(state.activeId).toBe('a')
    expect(state.nextNumber).toBe(3)
  })
})

describe('a query window\'s text', () => {
  it('is not kept at all when it does not fit, rather than as it was before', () => {
    const told = vi.fn()
    sqlStorage.onFull = told
    expect(saveSql('a', 'select 1;')).toBe(true)
    expect(told).not.toHaveBeenCalled()

    full = (key) => key === 'queryworkshop.sql.a'
    expect(saveSql('a', 'select 2;')).toBe(false)
    expect(told).toHaveBeenCalledTimes(1)
    expect(stored.has('queryworkshop.sql.a')).toBe(false)
    expect(loadSql('a')).toBe('')

    full = () => false
    expect(saveSql('a', 'select 3;')).toBe(true)
    expect(loadSql('a')).toBe('select 3;')
  })

  it('still reaches a new window when it is too large to keep', () => {
    full = () => true
    expect(stageSql('big', 'select 4;')).toBe(false)
    expect(loadSql('big')).toBe('select 4;')
    // Once the editor has it, there is nothing kept to read it from.
    unstageSql('big')
    expect(loadSql('big')).toBe('')
  })
})

describe('the database files to open again', () => {
  const database = (name: string, path: string | null, readOnly = false): CatalogDatabase => ({ name, path, readOnly, objects: [], macros: [] })
  const missing: UnavailableDatabase = { name: 'stock', path: 'E:\\data\\stock.duckdb', readOnly: true, error: 'The file does not exist.' }

  it('include one that could not be opened, without the reason', () => {
    saveDatabases([database('memory', null), database('sales', 'C:\\data\\sales.duckdb')], [missing])
    expect(loadDatabases()).toEqual([
      { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false },
      { name: 'stock', path: 'E:\\data\\stock.duckdb', readOnly: true }
    ])
  })

  it('list a file once when it is open and also listed as not available', () => {
    // The same file, as Windows sees it.
    saveDatabases([database('stock', 'e:\\DATA\\Stock.duckdb', true)], [missing])
    expect(loadDatabases()).toEqual([{ name: 'stock', path: 'e:\\DATA\\Stock.duckdb', readOnly: true }])
  })

  it('leave out one that a plain attach of its path would not open', () => {
    // Attached by a script with a key, as another kind of database, or with options.
    const locked: CatalogDatabase = { ...database('locked', 'C:\\data\\locked.duckdb'), reopenable: false }
    saveDatabases([database('memory', null), database('sales', 'C:\\data\\sales.duckdb'), locked], [])
    expect(loadDatabases()).toEqual([{ name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false }])
  })

  it('stop listing one remembered before, once it is open and known not to reopen', () => {
    // It failed to reopen at launch, and a script has since attached it with its key.
    const failed: UnavailableDatabase = { name: 'locked', path: 'C:\\data\\locked.duckdb', readOnly: false, error: 'Encrypted.' }
    saveDatabases([], [failed])
    expect(loadDatabases()).toEqual([{ name: 'locked', path: failed.path, readOnly: false }])
    saveDatabases([{ ...database('locked', failed.path), reopenable: false }], [failed])
    expect(loadDatabases()).toEqual([])
  })

  it('are none when the list cannot be read, and only the entries that are whole', () => {
    expect(loadDatabases()).toEqual([])
    for (const kept of ['{not json', '{"name":"sales"}', 'null']) {
      stored.set('queryworkshop.databases', kept)
      expect(loadDatabases(), kept).toEqual([])
    }
    const whole = { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false }
    stored.set('queryworkshop.databases', JSON.stringify([null, 'sales', { name: 'a', path: 7, readOnly: false }, { name: 'b', path: 'b.duckdb' }, whole]))
    expect(loadDatabases()).toEqual([whole])
  })

  it('stop being listed as not available once the engine has them open', () => {
    let state = reducer(initialState(), { type: 'unavailable', databases: [missing] })
    expect(state.unavailable).toEqual([missing])
    state = engine(state, { type: 'catalog', catalog: [database('stock', missing.path, true)] })
    expect(state.unavailable).toEqual([])
    // And one that is open already is not put on the list.
    expect(reducer(state, { type: 'unavailable', databases: [missing] }).unavailable).toEqual([])
  })
})
