// What the status bar says when several files are opened one after the other.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { combinedNotice, mendedPreview, misreadNotice, noticesInTurns, notReopenedNotice, refreshedNotice } from '../src/renderer/src/state/notices'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState } from '../src/renderer/src/state/storage'
import type { AppState, Notice } from '../src/renderer/src/state/model'
import type { Action } from '../src/renderer/src/state/reducer'

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('crypto', { randomUUID: () => 'first' })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

const problem = (text: string): Notice => ({ text, detail: `${text} (in full)`, error: true })
const news = (text: string): Notice => ({ text, error: false })

describe('combinedNotice', () => {
  it('is the last thing said when nothing went wrong, and nothing when nothing was said', () => {
    expect(combinedNotice([])).toBeNull()
    expect(combinedNotice([news('Opened "a".'), news('Opened "b".')])).toEqual(news('Opened "b".'))
  })

  it('is the problem when there is one, whatever else was said', () => {
    expect(combinedNotice([problem('Could not open "a".'), news('Opened "b".')])).toEqual(problem('Could not open "a".'))
  })

  it('tells the first of several problems, with all of them in the detail', () => {
    expect(combinedNotice([problem('one'), news('fine'), { text: 'two', error: true }])).toEqual({
      text: 'one (and 1 more)',
      detail: 'one (in full)\n\ntwo',
      error: true
    })
  })
})

describe('databases that could not be opened again at launch', () => {
  const failed = (name: string, error = 'IO Error: no'): Parameters<typeof notReopenedNotice>[0][number] => ({ name, path: `C:/data/${name}.duckdb`, readOnly: false, error })

  it('are all named, up to three, with their reason where it is the same', () => {
    expect(notReopenedNotice([failed('one')]).text).toBe('Could not reopen "one": no')
    expect(notReopenedNotice([failed('one'), failed('two')]).text).toBe('Could not reopen "one" and "two": no')
    expect(notReopenedNotice([failed('one'), failed('two'), failed('three')]).text).toBe('Could not reopen "one", "two" and "three": no')
    expect(notReopenedNotice(['one', 'two', 'three', 'four'].map((name) => failed(name))).text).toBe('Could not reopen "one", "two" and 2 others: no')
  })

  it('have the reason of the first where they differ, and all in the detail', () => {
    const { text, detail } = notReopenedNotice([failed('one'), failed('two', 'IO Error: why not')])
    expect(text).toBe('Could not reopen "one" and "two". "one": no')
    expect(detail).toBe('one (C:/data/one.duckdb)\nIO Error: no\n\ntwo (C:/data/two.duckdb)\nIO Error: why not')
  })
})

it('Refresh names the windows with something that is not committed', () => {
  expect(refreshedNotice(['a.sql', 'b.sql']).text).toBe('Object Explorer refreshed. What a.sql and b.sql have not committed is not shown.')
})

describe('files opened one after the other, as when several are given at launch', () => {
  /** The page's state, and the notices of the files as the page collects them. */
  const page = (): { state(): AppState; dispatch(action: Action): void; notices: ReturnType<typeof noticesInTurns> } => {
    let state = initialState()
    const dispatch = (action: Action): void => void (state = reducer(state, action))
    return { state: () => state, dispatch, notices: noticesInTurns((notice) => dispatch({ type: 'notice', notice })) }
  }
  const script = { path: 'C:\\work\\report.sql', encoding: 'utf8' as const }

  it('still say that a database could not be opened after the script given with it has opened', () => {
    const { state, dispatch, notices } = page()
    const failed = problem('Could not open "sales.duckdb": the file is in use')
    // Both arrive back to back, before the first has been dealt with.
    notices.begin()
    notices.begin()
    notices.end(failed)
    expect(state().notice).toEqual(failed)
    // The script's window clears the status bar; the script itself has nothing to say.
    dispatch({ type: 'newTab', id: 'report', file: script })
    expect(state().notice).toBeNull()
    notices.end(null)
    expect(state().notice).toEqual(failed)
  })

  it('say what was wrong with each of them', () => {
    const { state, dispatch, notices } = page()
    for (let file = 0; file < 3; file++) notices.begin()
    notices.end(problem('"a.sql" is not UTF-8.'))
    dispatch({ type: 'newTab', id: 'b', file: script })
    notices.end(problem('Could not open "b.sql".'))
    dispatch({ type: 'activate', id: 'first' })
    notices.end(null)
    expect(state().notice).toEqual({
      text: '"a.sql" is not UTF-8. (and 1 more)',
      detail: '"a.sql" is not UTF-8. (in full)\n\nCould not open "b.sql". (in full)',
      error: true
    })
  })

  it('say that a database was opened, after the script given with it', () => {
    const { state, dispatch, notices } = page()
    notices.begin()
    notices.begin()
    notices.end(news('Opened "sales".'))
    dispatch({ type: 'newTab', id: 'report', file: script })
    notices.end(null)
    expect(state().notice).toEqual(news('Opened "sales".'))
  })

  it('start afresh once all of them have been dealt with', () => {
    const { state, dispatch, notices } = page()
    notices.begin()
    notices.end(problem('Could not open "a.sql".'))
    // Later, another file from File > Open Recent: what the earlier one said is not said again.
    notices.begin()
    dispatch({ type: 'newTab', id: 'report', file: script })
    notices.end(null)
    expect(state().notice).toBeNull()
    notices.begin()
    notices.end(news('Opened "sales".'))
    expect(state().notice).toEqual(news('Opened "sales".'))
  })
})

describe('a file whose first rows were left out', () => {
  it('is said to be read with the options that it is read with', () => {
    const readWith = (...options: string[]) => ({ path: 'C:\\cut.csv', how: 'cut' as const, skipped: 2, reading: { options, whole: true } })
    const filled = readWith('null_padding = true', "delim = ';'")
    expect(mendedPreview(filled)?.notes?.[1]).toBe('With null_padding = true, as in the line with CREATE TABLE, it reads them too.')
    expect(misreadNotice([filled]).detail).toContain('With null_padding = true in read_csv')
    const other = readWith("new_line = '\\r\\n'")
    expect(mendedPreview(other)?.notes?.[1]).toBe('With the options of the line with CREATE TABLE, it reads them too.')
    expect(misreadNotice([other]).detail).not.toContain('null_padding')
  })
})

describe('news found as the user comes back', () => {
  const gone: Notice = { text: '"report.sql" was deleted.', detail: 'No longer there:\nC:\\report.sql', error: false, onReturn: true }
  /** What the status bar says once `gone` is found while it says `shown`. */
  const found = (shown: Notice): Notice | null =>
    [shown, gone].reduce((state, notice) => reducer(state, { type: 'notice', notice }), initialState()).notice

  it('is said beside news that stays, which goes on offering its query', () => {
    const offered = misreadNotice([{ path: 'C:\\ragged.csv', how: 'unsplit', reading: { options: ['null_padding = true'], whole: true } }])
    const both = found(offered)
    expect(both).toMatchObject({ text: `${offered.text} ${gone.text}`, query: offered.query, queryOf: ['C:\\ragged.csv'], error: false, stays: true })
    expect(both?.detail).toBe(`${offered.detail}\n\n${gone.detail}`)
  })

  it('takes the place of news that is only for a moment', () => {
    expect(found(news('Formatted.'))).toEqual(gone)
  })
})
