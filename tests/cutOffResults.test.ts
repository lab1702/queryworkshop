/** A result cut off at the row limit says so where its rows are looked at, not only in Messages. */
/// <reference path="../src/renderer/src/env.d.ts" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ResultsPane, cutOffNote } from '../src/renderer/src/components/ResultsPane'
import { StatusBar } from '../src/renderer/src/components/StatusBar'
import { initialState } from '../src/renderer/src/state/storage'
import type { QueryTab, ResultSet } from '../src/renderer/src/state/model'

const result = (key: string, rowCount: number, truncated: boolean): ResultSet => ({
  key,
  resultId: 0,
  columns: [{ name: 'a', type: 'INTEGER', align: 'right' }],
  rowCount,
  done: true,
  truncated,
  source: { sql: 'select 1' } as ResultSet['source']
})

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, length: 0, key: () => null })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})

const tabWith = (...results: ResultSet[]): QueryTab => ({ ...initialState().tabs[0], status: 'ok', results })
const bar = (tab: QueryTab): string =>
  renderToStaticMarkup(createElement(StatusBar, { engine: { state: 'ready', version: 'v1', database: 'memory' }, tab, notice: null, tabMovesFocus: false }))
const pane = (tab: QueryTab): string => renderToStaticMarkup(createElement(ResultsPane, { tab, onPane: () => undefined, onSave: () => undefined }))

describe('a result that was cut off', () => {
  it('is not counted in the status bar as if it were whole', () => {
    expect(bar(tabWith(result('a', 200_000, true)))).toContain('200,000+ rows (cut off)')
    expect(bar(tabWith(result('a', 1, true)))).toContain('1+ rows (cut off)')
    expect(bar(tabWith(result('a', 5, false), result('b', 200_000, true)))).toContain('200,005+ rows (cut off)')
  })

  it('says so under its own grid, and only there', () => {
    const drawn = pane(tabWith(result('a', 5, false), result('b', 200_000, true)))
    expect(drawn.match(/result-cut-off/g)).toHaveLength(1)
    expect(drawn).toContain('only the first 200,000 rows are here')
  })

  it('names Parquet as the way to all of the rows only where the query can be run again', () => {
    expect(cutOffNote(result('a', 200_000, true))).toContain('.parquet')
    expect(cutOffNote({ rowCount: 200_000 })).not.toContain('.parquet')
    expect(cutOffNote({ rowCount: 200_000, source: { sql: '', changes: true } as ResultSet['source'] })).not.toContain('.parquet')
  })
})

describe('a whole result', () => {
  it('is counted as before', () => {
    /** What the bar says, without its tooltips. */
    const said = (html: string): string => html.replace(/<[^>]*>/g, '')
    expect(said(bar(tabWith(result('a', 200_000, false))))).toContain('200,000 rows')
    expect(said(bar(tabWith(result('a', 1, false))))).toMatch(/1 row(?!s)/)
    expect(bar(tabWith(result('a', 200_000, false)))).not.toContain('cut off')
    expect(pane(tabWith(result('a', 200_000, false)))).not.toContain('result-cut-off')
  })
})
