import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { gatherPaths, isWebAddress, launchFiles, OPEN_FILE_QUIET_MS, RESULT_FILTERS, saveDialogPath } from '../src/main/paths'
import { formatOf } from '../src/shared/results'

// launchFiles answers with real paths, and the temp folder can have another
// spelling (a short name on Windows, /var for /private/var on macOS).
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-paths-')))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

for (const name of ['report.sql', 'shop.duckdb', 'data.csv', 'notes.log', 'my query.sql']) writeFileSync(join(dir, name), '')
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

  it('finds data files too, which any file can be opened with the app as', async () => {
    const address = pathToFileURL(join(dir, 'data.csv')).href
    expect(await launchFiles([address, 'shop.duckdb', 'report.sql'], dir)).toEqual([join(dir, 'shop.duckdb'), join(dir, 'data.csv'), join(dir, 'report.sql')])
  })

  it('leaves out switches and folders', async () => {
    const args = ['--inspect=0', '--user-data-dir=x.sql', '--log-file=notes.log', '.', dir, '', 'folder.sql', 'sub', 'report.sql']
    expect(await launchFiles(args, dir)).toEqual([join(dir, 'report.sql')])
  })

  it('has the paths of files that are not there, for the page to say so', async () => {
    expect(await launchFiles(['gone.sql', 'report.sql', join('no folder', 'gone.csv'), 'gone.duckdb'], dir)).toEqual([
      join(dir, 'gone.duckdb'),
      join(dir, 'gone.sql'),
      join(dir, 'report.sql'),
      join(dir, 'no folder', 'gone.csv')
    ])
  })

  it('has files of kinds the app does not open too, for the page to say so', async () => {
    const address = pathToFileURL(join(dir, 'notes.log')).href
    expect(await launchFiles(['notes.log', 'shop.duckdb', address], dir)).toEqual([join(dir, 'shop.duckdb'), join(dir, 'notes.log')])
  })

  it('leaves out the files of the app itself, however they are written', async () => {
    const own = [join(dir, 'QueryWorkshop.exe'), join(dir, 'app.asar')]
    for (const path of own) writeFileSync(path, '')
    expect(await launchFiles([own[0], 'app.asar', join('sub', '..', 'QueryWorkshop.exe'), 'report.sql'], dir, own)).toEqual([join(dir, 'report.sql')])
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

  it('leaves out an address that is not of a file here, and has that of one that is not there', async () => {
    const args = ['file://%zz/report.sql', pathToFileURL(join(dir, 'gone.sql')).href]
    expect(await launchFiles(args, dir)).toEqual([join(dir, 'gone.sql')])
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
  const letters = [...'abcdefghijklmnopqrstuvwxyz']
  const pairs = letters.flatMap((first) => letters.map((second) => first + second))
  const formatOrRefused = (name: string): string => {
    try {
      return formatOf(name)
    } catch {
      return 'refused'
    }
  }
  // Every extension formatOf tells apart: found by trying all of up to three letters, and the longer names of data files.
  const known = [
    ...letters,
    ...pairs,
    ...pairs.flatMap((pair) => letters.map((last) => pair + last)),
    ...['json', 'jsonl', 'ndjson', 'jsonc', 'geojson', 'parq', 'parquet', 'text', 'xlsx', 'arrow', 'avro', 'feather', 'zstd', 'gzip', 'snappy', 'duckdb']
  ].filter((extension) => formatOrRefused(`results.${extension}`) !== 'csv')

  it('finds the extensions formatOf goes by', () => {
    expect(known).toEqual(expect.arrayContaining(['gz', 'zst', 'xls', 'xlsx', 'json', 'jsonl', 'parquet', 'parq', 'tsv']))
  })

  // Windows adds the first extension offered to a name whose own is not offered:
  // "results.parquet" would be saved as CSV, as "results.parquet.csv", and
  // "results.csv.gz" as "results.csv.gz.csv" instead of being refused.
  it('has every name the results are saved by format for, or refused for, whatever the result', () => {
    for (const extension of ['csv', ...known]) expect(offered).toContain(extension)
  })

  it('offers CSV first, and each kind under the format its names are saved in', () => {
    expect(RESULT_FILTERS[0].extensions).toEqual(['csv'])
    // Those that are refused say so in the list already.
    expect(RESULT_FILTERS.slice(-2).map((filter) => filter.name)).toEqual(['Compressed files (not supported)', 'Excel workbooks (not supported)'])
    const formats = RESULT_FILTERS.map((filter) => [...new Set(filter.extensions.map((extension) => formatOrRefused(`results.${extension}`)))])
    expect(formats).toEqual([['csv'], ['tsv'], ['json'], ['ndjson'], ['parquet'], ['refused'], ['refused']])
  })
})

describe('isWebAddress', () => {
  // Monaco offers Ctrl+click on both kinds of link the editor finds in a script.
  it('takes http and https links, which go to the browser', () => {
    expect(isWebAddress('https://duckdb.org/docs')).toBe(true)
    expect(isWebAddress('http://localhost:8080/')).toBe(true)
    expect(isWebAddress('HTTP://EXAMPLE.COM')).toBe(true)
  })

  it('leaves out every other kind of address, and what is not an address', () => {
    for (const url of ['file:///C:/Windows/system32/calc.exe', 'javascript:alert(1)', 'mailto:me@example.com', 'ms-settings:', 'httpx://example.com', 'not a url', '']) {
      expect(isWebAddress(url)).toBe(false)
    }
  })
})
