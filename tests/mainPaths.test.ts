import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { gatherPaths, launchFiles, OPEN_FILE_QUIET_MS, RESULT_FILTERS, saveDialogPath } from '../src/main/paths'
import { formatOf } from '../src/shared/results'

const dir = mkdtempSync(join(tmpdir(), 'querywright-paths-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

for (const name of ['report.sql', 'shop.duckdb', 'data.csv', 'notes.txt', 'my query.sql']) writeFileSync(join(dir, name), '')
mkdirSync(join(dir, 'folder.sql'))
mkdirSync(join(dir, 'sub'))
writeFileSync(join(dir, 'sub', 'inner.sql'), '')

describe('launchFiles', () => {
  it('finds the script and database files, by full path or relative to where the app was started', async () => {
    expect(await launchFiles([join(dir, 'shop.duckdb'), 'report.sql', join('sub', 'inner.sql')], dir)).toEqual([
      join(dir, 'shop.duckdb'),
      join(dir, 'report.sql'),
      join(dir, 'sub', 'inner.sql')
    ])
  })

  it('puts the databases first, so that a script given with one opens in it', async () => {
    expect(await launchFiles(['report.sql', 'shop.duckdb', join('sub', 'inner.sql')], dir)).toEqual([
      join(dir, 'shop.duckdb'),
      join(dir, 'report.sql'),
      join(dir, 'sub', 'inner.sql')
    ])
  })

  it('leaves out switches, folders, files that are not there and files of other kinds', async () => {
    const args = ['--inspect=0', '--user-data-dir=x.sql', '.', dir, '', 'gone.sql', 'folder.sql', 'data.csv', 'notes.txt', 'report.sql']
    expect(await launchFiles(args, dir)).toEqual([join(dir, 'report.sql')])
  })

  it('names a file once however often it is given', async () => {
    expect(await launchFiles(['report.sql', join(dir, 'report.sql')], dir)).toEqual([join(dir, 'report.sql')])
  })

  it('takes a file given by its address, as "Open with" gives it on Linux desktops', async () => {
    const address = pathToFileURL(join(dir, 'my query.sql')).href
    expect(address).toMatch(/^file:\/\/\/.*my%20query\.sql$/)
    expect(await launchFiles([address, pathToFileURL(join(dir, 'shop.duckdb')).href], '/')).toEqual([
      join(dir, 'shop.duckdb'),
      join(dir, 'my query.sql')
    ])
    // Named once, whichever way it is given.
    expect(await launchFiles([address, join(dir, 'my query.sql')], dir)).toEqual([join(dir, 'my query.sql')])
  })

  it('leaves out an address that is not of a file here, or of a file of another kind', async () => {
    const args = ['file://%zz/report.sql', 'file:report.sql', pathToFileURL(join(dir, 'gone.sql')).href, pathToFileURL(join(dir, 'data.csv')).href]
    expect(await launchFiles(args, dir)).toEqual([])
  })

  it('finds nothing when there is nothing', async () => {
    expect(await launchFiles([], dir)).toEqual([])
  })
})

describe('gatherPaths', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('hands on files that come one after the other as one list, once none has come for a moment', () => {
    vi.useFakeTimers()
    const flushed: string[][] = []
    const gather = gatherPaths((paths) => flushed.push(paths))
    gather('report.sql')
    vi.advanceTimersByTime(OPEN_FILE_QUIET_MS - 1)
    gather('shop.duckdb')
    vi.advanceTimersByTime(OPEN_FILE_QUIET_MS - 1)
    gather('other.sql')
    expect(flushed).toEqual([])
    vi.advanceTimersByTime(OPEN_FILE_QUIET_MS)
    expect(flushed).toEqual([['report.sql', 'shop.duckdb', 'other.sql']])
  })

  it('hands on a file that comes later in a list of its own', () => {
    vi.useFakeTimers()
    const flushed: string[][] = []
    const gather = gatherPaths((paths) => flushed.push(paths))
    gather('report.sql')
    gather('shop.duckdb')
    vi.advanceTimersByTime(OPEN_FILE_QUIET_MS)
    gather('later.sql')
    vi.advanceTimersByTime(OPEN_FILE_QUIET_MS)
    expect(flushed).toEqual([['report.sql', 'shop.duckdb'], ['later.sql']])
  })
})

describe('saveDialogPath', () => {
  it('starts in the folder of a file that is given by its full path', () => {
    expect(saveDialogPath(join(dir, 'report.sql'), 'query.sql')).toBe(join(dir, 'report.sql'))
  })

  it('takes only the name from anything else, so the system chooses the folder', () => {
    expect(saveDialogPath('SQLQuery1.sql', 'query.sql')).toBe('SQLQuery1.sql')
    expect(saveDialogPath('sub/inner.sql', 'query.sql')).toBe('inner.sql')
  })

  it('falls back when the page gives no name', () => {
    expect(saveDialogPath(undefined, 'query.sql')).toBe('query.sql')
    expect(saveDialogPath(42, 'results.csv')).toBe('results.csv')
  })
})

describe('the kinds of file Save Results As offers', () => {
  const offered = RESULT_FILTERS.flatMap((filter) => filter.extensions)

  // Windows adds the first extension offered to a name whose own is not offered:
  // "results.parquet" would be saved as CSV, as "results.parquet.csv".
  it('has every name the results are saved by format for, whatever the result', () => {
    for (const extension of ['csv', 'tsv', 'tab', 'txt', 'json', 'jsonl', 'ndjson', 'parquet']) expect(offered).toContain(extension)
  })

  it('offers CSV first, and each kind under the format its names are saved in', () => {
    expect(RESULT_FILTERS[0].extensions).toEqual(['csv'])
    const formats = RESULT_FILTERS.map((filter) => [...new Set(filter.extensions.map((extension) => formatOf(`results.${extension}`)))])
    expect(formats).toEqual([['csv'], ['tsv'], ['json'], ['ndjson'], ['parquet']])
  })
})
