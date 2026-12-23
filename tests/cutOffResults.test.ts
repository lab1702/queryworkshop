/** A result cut off at the row limit says so where its rows are looked at, not only in Messages. */
/// <reference path="../src/renderer/src/env.d.ts" />
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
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

  it('gives the true limit, and what to do, where there was no more memory for it', () => {
    const full = (key: string): ResultSet => ({ ...result(key, 1_000, true), truncatedBy: 'memory' })
    const note = cutOffNote(full('a'))
    expect(note).toMatch(/^Cut off at the memory limit: only the first 1,000 rows are here, as the results in all query windows together /)
    expect(note).toContain('Close query windows')
    // Run again, a change would be made twice.
    const changing = cutOffNote({ ...full('a'), source: { ...full('a').source!, changes: true } })
    expect(changing).toContain('running it again would change it again')
    expect(changing).not.toContain('Close query windows')
    expect(cutOffNote({ ...full('a'), source: undefined })).not.toContain('run it again')
    expect(note).toContain('.parquet')
    expect(note).not.toContain('row limit')
    expect(cutOffNote(result('a', 200_000, true))).not.toContain('memory')
    expect(bar(tabWith(full('a')))).toContain('cut off at the memory limit for all results, so')
    expect(bar(tabWith(result('b', 1, true)))).toContain('cut off at the row limit, so')
    expect(bar(tabWith(full('a'), result('b', 1, true)))).toContain('cut off at the row limit or the memory limit, so')
  })

  it('names a statement that writes all of the rows as CSV, which DuckDB takes as it is written', async () => {
    const copy = /COPY \(your query\) TO 'folder\/file\.csv'/.exec(cutOffNote(result('a', 200_000, true)))![0]
    const folder = mkdtempSync(join(tmpdir(), 'queryworkshop-copy-'))
    const database = await DuckDBInstance.create(':memory:')
    const connection = await database.connect()
    try {
      const file = join(folder, 'file.csv')
      for (const query of ['select range as i from range(3)', 'from range(3) t(i)', 'with a as (from range(3) t(i)) from a']) {
        await connection.run(copy.replace('your query', query).replace('folder/file.csv', () => file.replaceAll("'", "''")))
        expect(readFileSync(file, 'utf8').split(/\r?\n/)).toEqual(['i', '0', '1', '2', ''])
      }
    } finally {
      connection.closeSync()
      database.closeSync()
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
    }
    expect(cutOffNote({ rowCount: 200_000 })).not.toContain('COPY')
    expect(cutOffNote({ rowCount: 200_000, source: { sql: '', changes: true } as ResultSet['source'] })).not.toContain('COPY')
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
