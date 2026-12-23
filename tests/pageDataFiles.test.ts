// @vitest-environment happy-dom
// Data files in the page: picked in Open Database, given to the app, shown as one column for rows that differ in
// length, and files of other kinds, for which there is a query to try or a word on what to save them as.
import { afterEach, describe, expect, it } from 'vitest'
import { previewScript } from '../src/shared/files'
import type { CellValue } from '../src/shared/protocol'
import { attached, settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const csv = 'C:\\data\\people.csv'
const recentOf = (app: StartedPage): unknown => JSON.parse(app.kept.get('queryworkshop.recent') ?? '[]')
/** What the engine answers of how a file can be read: with these options of its reader, for all of it or only for its preview. */
const readWith = (options: string[], whole = true): object => ({ options, whole })
const PADDED = readWith(['null_padding = true'])
/** The preview that is offered of the file, read with these options. */
const offeredFor = (path: string, options: string[]): string => `${previewScript([path], null, new Map([[path, { shown: options, kept: options }]]))}`
const textOf = (app: StartedPage, tabId = app.active()): string => app.editor.handle.snapshot(tabId).text
/** Opens the query that the status bar offers. */
const takeOffer = async (app: StartedPage): Promise<void> => {
  await app.click(app.one('.status-text button'))
  await app.click([...app.host.querySelectorAll('.notice-detail button')].find((each) => each.textContent === 'Open in New Query')!)
}
const sentTypes = (app: StartedPage): string[] => app.sent.map(({ type }) => type)

describe('a data file picked in Open Database', () => {
  it.each(['openDatabase', 'openDatabaseReadOnly'] as const)('has its rows shown and is not attached, with %s', async (command) => {
    const app = await startPage({ main: { chooseDatabase: async () => csv } })
    await app.command(command)
    expect(app.runs().at(-1)!.sql).toContain(`FROM system.main.read_csv('${csv}')`)
    expect(app.tabs().at(-1)).toMatchObject({ title: 'people.csv', active: true, database: 'memory' })
    expect(sentTypes(app)).not.toContain('attach')
    expect(recentOf(app)).toEqual([{ path: csv, kind: 'data' }])
  })

  it('is still made a database by New Database, whatever its name', async () => {
    const app = await startPage({ main: { chooseDatabase: async () => csv } })
    await app.command('newDatabase')
    expect(app.sent.at(-1)).toMatchObject({ type: 'attach', path: csv, create: true })
    await app.answer('attach', attached('people', csv))
  })

  it('that was listed as a database for having been opened so before is shown as a data file from there', async () => {
    const app = await startPage({ stored: { 'queryworkshop.recent': JSON.stringify([{ path: csv, kind: 'database', readOnly: true }]) } })
    app.told.open!(csv, false)
    await settle()
    expect(app.runs()).toHaveLength(1)
    expect(sentTypes(app)).not.toContain('attach')
  })
})

it('a data file the app is given is shown as one that is dropped', async () => {
  const app = await startPage()
  app.told.open!(csv, true)
  await settle()
  const [given] = app.runs()
  await app.end()
  await app.drop(csv)
  expect(app.runs()[1].sql).toBe(given.sql)
})

describe('the preview of a CSV file that DuckDB did not split', () => {
  const rows = [['1,Ann,Oslo'], ['2,Bob,Rome,extra'], ['3,Cy,Paris']]
  /** Has the last run give a result with these columns and rows, as its `resultId`th. */
  const gives = async (app: StartedPage, names: string[], values: CellValue[][], resultId = 0, run = app.runs().at(-1)!): Promise<void> => {
    const { tabId, runId } = run
    const columns = names.map((name) => ({ name, type: 'VARCHAR', align: 'left' as const }))
    await app.say({ type: 'resultStart', tabId, runId, resultId, columns })
    await app.say({ type: 'rows', tabId, runId, resultId, rows: values })
    await app.say({ type: 'resultEnd', tabId, runId, resultId, rowCount: values.length, truncated: false })
  }

  it('is said to be one column, with why and a query that splits it, which waits to be run', async () => {
    const app = await startPage()
    await app.drop(csv)
    await gives(app, ['id,name,city'], rows)
    await app.end()
    expect(app.sent.at(-1)).toMatchObject({ type: 'fileReading', path: csv, padded: true })
    await app.answer('fileReading', PADDED)
    expect(app.notice()).toMatchObject({
      text: '"people.csv" was read as one column: its rows differ in length. Click here for a query to try.',
      detail: expect.stringContaining('null_padding = true'),
      error: false
    })
    await app.click(app.one('.status-text button'))
    // What the button opens can be read before it is opened.
    expect(app.one('.notice-detail pre').textContent).toContain(`FROM system.main.read_csv('${csv}', null_padding = true)`)
    // The panel has a button for it, and is what the click was for.
    expect(app.one('.notice-detail pre').textContent).not.toContain('Click here')
    const button = [...app.host.querySelectorAll('.notice-detail button')].find((each) => each.textContent === 'Open in New Query')!
    await app.click(button)
    expect(app.host.querySelector('.notice-detail')).toBeNull()
    expect(app.tabs()).toHaveLength(3)
    expect(textOf(app)).toBe(offeredFor(csv, ['null_padding = true']))
    // Named after the file, as its preview is.
    expect(app.tabs().at(-1)).toMatchObject({ title: 'people.csv (2)', previewOf: csv, dirty: false })
    expect(app.runs()).toHaveLength(1)
    expect(document.activeElement).toBe(app.one('.fake-editor'))
  })

  it('is named among several files', async () => {
    const app = await startPage()
    await app.drop('C:\\data\\good.csv', csv, 'C:\\data\\a.json')
    await gives(app, ['id', 'name'], [['1', 'Ann']])
    await gives(app, ['id,name,city'], rows, 1)
    await gives(app, ['a,b'], [['x,y,z']], 2)
    await app.end()
    // Asked of the CSV file with several columns alone, and said once that is known.
    expect(app.sent.filter(({ type }) => type === 'skippedRows')).toMatchObject([{ path: 'C:\\data\\good.csv' }])
    await app.answer('skippedRows', { rows: 0, header: true })
    await app.answer('fileKeeping', null)
    await app.answer('fileReading', PADDED)
    expect(app.notice()?.text).toMatch(/^"people\.csv" was read as one column/)
  })

  it('is said of every one of the files the app is given together, once all are read, in their order', async () => {
    const app = await startPage()
    const paths = ['C:\\data\\one.csv', 'C:\\data\\two.csv', 'C:\\data\\good.json']
    for (const path of paths) app.told.open!(path, true)
    await settle()
    const [first, second, last] = app.runs()
    const ends = (run: typeof first): Promise<void> => app.say({ type: 'runEnd', tabId: run.tabId, runId: run.runId, status: 'ok', elapsedMs: 1, database: 'memory' })
    // The second is read before the first.
    for (const run of [second, first]) {
      await gives(app, ['id,name,city'], rows, 0, run)
      await ends(run)
    }
    expect(app.notice()).toBeNull()
    await ends(last)
    for (let each = 0; each < 2; each++) await app.answer('fileReading', PADDED)
    expect(app.notice()?.text).toBe('2 of the files were read as one column each: their rows differ in length. Click here for a query to try.')
    expect(app.notice()?.detail).toContain(`${paths[0]}\n${paths[1]}\n`)
    expect(app.notice()?.detail).not.toContain('good.json')

    // And of the next one by itself.
    app.told.open!(paths[1], true)
    await settle()
    await gives(app, ['id,name,city'], rows)
    await app.end()
    await app.answer('fileReading', PADDED)
    expect(app.notice()?.text).toMatch(/^"two\.csv" was read as one column/)
  })

  it('is said with the problem another file of the drop had, and offers a query for both', async () => {
    const app = await startPage()
    await app.drop(csv, 'C:\\data\\app.log')
    await gives(app, ['id,name,city'], rows)
    await app.end()
    expect(app.notice()?.text).toMatch(/^Cannot open "app\.log"/)
    await app.answer('fileReading', PADDED)
    expect(app.notice()).toMatchObject({
      text: expect.stringMatching(/^"people\.csv" was read as one column: its rows differ in length\. Cannot open "app\.log": .* Click here for a query to try\.$/),
      detail: expect.stringMatching(/null_padding = true[^]*app\.log/),
      error: true
    })
    await takeOffer(app)
    expect(textOf(app)).toBe(`${offeredFor(csv, ['null_padding = true'])}\nSELECT * FROM read_csv('C:\\data\\app.log');\n`)
    expect(app.tabs().at(-1)!.title).toMatch(/^SQLQuery/)
  })

  it('has the statement that keeps the file as a table keep all of it, in a window whose text was not touched', async () => {
    const app = await startPage()
    await app.drop(csv)
    const window = app.active()
    const shown = textOf(app)
    await gives(app, ['id,name,city'], rows)
    await app.end()
    await app.answer('fileReading', PADDED)
    const text = textOf(app, window)
    // The query stays as it was run, and what is wrong with it is said with it, for as long as the text is there.
    expect(text).toContain(`\nSELECT * FROM system.main.read_csv('${csv}')\nLIMIT 1000;\n`)
    expect(text).toContain('\n-- DuckDB read it as one column, as its rows differ in length.\n-- With null_padding = true, as in the line with CREATE TABLE, it splits them.\n')
    expect(text).toContain(`AS SELECT * FROM system.main.read_csv('${csv}', null_padding = true);\n`)
    expect(app.tabs().at(-1)).toMatchObject({ dirty: false })

    await app.drop(csv)
    app.editor.type(app.active(), `${shown}-- mine`)
    await gives(app, ['id,name,city'], rows)
    await app.end()
    await app.answer('fileReading', PADDED)
    expect(textOf(app)).toBe(`${shown}-- mine`)
    expect(app.notice()?.text).toMatch(/^"people\.csv" was read as one column/)
  })

  it('is not said of a run that was cancelled, or of a query of the user', async () => {
    const app = await startPage()
    await app.drop(csv)
    await gives(app, ['id,name,city'], rows)
    await app.end({ status: 'cancelled' })
    expect(app.notice()).toBeNull()

    await app.command('execute')
    await gives(app, ['id,name,city'], rows)
    await app.end()
    expect(app.notice()).toBeNull()
  })
})

describe('the preview of a CSV file whose first rows DuckDB left out', () => {
  /** Drops the file, whose preview has this many rows, and has the engine say what was left out. */
  const shows = async (app: StartedPage, count: number, left: object | null, reading?: object): Promise<void> => {
    await app.drop(csv)
    const { tabId, runId } = app.runs().at(-1)!
    const columns = ['column0', 'column1'].map((name) => ({ name, type: 'VARCHAR', align: 'left' as const }))
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: Array.from({ length: count }, () => ['a', 'b']) })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: count, truncated: false })
    await app.end()
    await (left ? app.answer('skippedRows', left) : app.answer('skippedRows', 'No such file', false))
    if (reading) await app.answer('fileReading', reading)
  }

  it('is said to lack them, with a query that keeps them', async () => {
    const app = await startPage()
    await shows(app, 1, { rows: 3, header: false }, PADDED)
    expect(app.notice()).toMatchObject({
      text: 'The first 3 rows of "people.csv" were left out: its rows differ in length. Click here for a query to try.',
      detail: expect.stringContaining('which is right where they are a title'),
      error: false
    })
    // The window that lacks them says so, and keeps them in the table that is made with it.
    expect(textOf(app)).toContain('\n-- DuckDB left out its first 3 rows, which differ in length from the rest.\n-- With null_padding = true, as in the line with CREATE TABLE, it reads them too.\n')
    expect(textOf(app)).toContain(`AS SELECT * FROM system.main.read_csv('${csv}', null_padding = true);\n`)
    await takeOffer(app)
    expect(textOf(app)).toBe(offeredFor(csv, ['null_padding = true']))
  })

  it('is given no statement that would lose them where none is known that keeps them', async () => {
    const app = await startPage()
    await shows(app, 1, { rows: 1, header: false }, readWith(['null_padding = true'], false))
    expect(textOf(app)).toContain('\n-- DuckDB left out its first row, which differs in length from the rest.\n')
    expect(textOf(app)).not.toContain('CREATE')
    await takeOffer(app)
    expect(textOf(app)).toContain('null_padding = true)\nLIMIT 1000;\n')
    expect(textOf(app)).not.toContain('CREATE')
  })

  it('is said to where names were found for the columns only if more was left out than is shown', async () => {
    const app = await startPage()
    await shows(app, 1, { rows: 3, header: true }, PADDED)
    expect(app.notice()?.text).toMatch(/^The first 3 rows of /)
    await shows(app, 3, { rows: 2, header: true })
    expect(app.notice()).toBeNull()
  })

  it('is left at that where nothing was left out, or that cannot be told', async () => {
    const app = await startPage()
    await shows(app, 2, { rows: 0, header: false })
    expect(app.notice()).toBeNull()
    await shows(app, 2, null)
    expect(app.notice()).toBeNull()
  })
})

describe('the preview of a data file that fails', () => {
  const fails = async (app: StartedPage, text: string): Promise<void> => {
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId, runId, severity: 'error', text })
    await app.end({ status: 'error' })
  }

  it('has a query in its place that reads the file, with why it is needed', async () => {
    const app = await startPage()
    await app.drop(csv)
    const before = textOf(app)
    await fails(app, 'Invalid Input Error: ...')
    expect(app.sent.at(-1)).toMatchObject({ type: 'fileReading', path: csv, padded: false })
    await app.answer('fileReading', readWith(["encoding = 'windows-1252'", 'null_padding = true']))
    expect(app.notice()).toMatchObject({
      text: '"people.csv" could not be read as it is: it is not in UTF-8 and its rows differ in length. Click here for a query to try.',
      detail: expect.stringContaining('DuckDB downloads an extension for that the first time.'),
      error: true
    })
    // The error in Messages is of the text as it was.
    expect(textOf(app)).toBe(before)
    await takeOffer(app)
    expect(textOf(app)).toBe(offeredFor(csv, ["encoding = 'windows-1252'", 'null_padding = true']))
    expect(app.runs()).toHaveLength(1)
  })

  it('is looked into only for the file that failed, and those behind it are offered with it', async () => {
    const app = await startPage()
    const [good, bad, last] = ['good.csv', 'bad.xlsx', 'last.json'].map((name) => `C:\\data\\${name}`)
    await app.drop(good, bad, last)
    const { tabId, runId } = app.runs()[0]
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: ['id', 'name'].map((name) => ({ name, type: 'VARCHAR', align: 'left' })) })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: [['1', 'Ann']] })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 1, truncated: false })
    await fails(app, "Invalid Input Error: read_xlsx: Failed to parse cell 'B4'")
    // The last result may be what there was of a file with an error in it. This one has none.
    await app.answer('fileReading', null)
    expect(app.sent.at(-1)).toMatchObject({ type: 'fileReading', path: bad })
    await app.answer('fileReading', readWith(['all_varchar = true']))
    await app.answer('skippedRows', { rows: 0, header: true })
    await app.answer('fileKeeping', null)
    expect(app.notice()?.text).toBe('"bad.xlsx" could not be read as it is: a column has values of more than one type. Click here for a query to try.')
    await takeOffer(app)
    expect(textOf(app)).toBe(`${offeredFor(bad, ['all_varchar = true'])}\n${previewScript([last])}`)
    expect(app.tabs().at(-1)!.title).toBe('bad.xlsx and 1 more')
  })

  it('has those behind it offered as they can be read too, and as they are where nothing is known of them', async () => {
    const app = await startPage()
    const [bad, footer, long, unknown] = ['bad.csv', 'footer.csv', 'long.csv', 'unknown.xlsx'].map((name) => `C:\\data\\${name}`)
    await app.drop(bad, footer, long, unknown)
    await fails(app, 'Invalid Input Error: ...')
    await app.answer('fileReading', readWith(["encoding = 'latin-1'"]))
    await app.answer('fileReading', PADDED)
    await app.answer('fileReading', null)
    await app.answer('fileReading', null)
    // Nothing is in the way of the last two, so what they lack is looked for in what they show.
    await app.answer('filePreview', { columns: ['column0', 'column1'], rows: [[]] })
    await app.answer('filePreview', { columns: ['id'], rows: [['1']] })
    await app.answer('skippedRows', { rows: 3, header: false })
    await app.answer('fileKeeping', null)
    expect(app.notice()).toBeNull()
    await app.answer('fileReading', PADDED)
    expect(app.notice()?.text).toBe('"bad.csv" could not be read as it is: it is not in UTF-8. Click here for a query to try.')
    await takeOffer(app)
    const [encoded, padded] = [["encoding = 'latin-1'"], ['null_padding = true']]
    expect(textOf(app)).toBe([offeredFor(bad, encoded), offeredFor(footer, padded), offeredFor(long, padded), previewScript([unknown])].join('\n'))
  })

  it('is left at the error where no way is known to read it', async () => {
    const app = await startPage()
    await app.drop(csv)
    await fails(app, 'IO Error: ...')
    await app.answer('fileReading', null)
    expect(app.notice()).toBeNull()
    expect(app.status()).toBe('Query completed with errors.')
  })

  it.each([
    "Extension Autoloading Error: An error occurred while trying to automatically install the required extension 'excel:\nFailed to download extension \"excel\" at URL \"http://extensions.duckdb.org/x\"",
    'Catalog Error: Table Function with name "read_xlsx" is not in the catalog, but it exists in the excel extension.'
  ])('says that DuckDB lacks what it reads workbooks with: %s', async (error) => {
    const app = await startPage()
    await app.drop('C:\\data\\book.xlsx')
    await fails(app, error)
    expect(app.notice()).toMatchObject({
      text: '"book.xlsx" was not read: DuckDB\'s extension for Excel workbooks could not be downloaded or loaded.',
      detail: expect.stringContaining('Press F5 to try again once there is a connection to the internet, or save the workbook as .csv.'),
      error: true
    })
    expect(sentTypes(app)).not.toContain('fileReading')
  })
})

it('a workbook is shown as other data files are, with how to name another sheet, and is a recent file', async () => {
  const app = await startPage()
  await app.drop('C:\\data\\[1] book.xlsx')
  const { sql } = app.runs()[0]
  expect(sql).toContain("SELECT * FROM system.main.read_xlsx('C:\\data\\[1] book.xlsx', stop_at_empty = false)\nLIMIT 1000;\n")
  expect(sql).toContain('-- CREATE TABLE "[1] book" AS SELECT * FROM system.main.read_xlsx(')
  expect(sql).toContain("\n-- This is its first sheet. For another, give its name in both statements: read_xlsx('...', sheet = 'Name', ...).\n")
  expect(app.tabs().at(-1)).toMatchObject({ title: '[1] book.xlsx', previewOf: 'C:\\data\\[1] book.xlsx' })
  expect(recentOf(app)).toEqual([{ path: 'C:\\data\\[1] book.xlsx', kind: 'data' }])
})

describe('a data file whose preview shows not all that is known of it', () => {
  const shows = async (app: StartedPage, path: string, names: string[], values: CellValue[][]): Promise<void> => {
    await app.drop(path)
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: names.map((name) => ({ name, type: 'VARCHAR', align: 'left' })) })
    await app.say({ type: 'rows', tabId, runId, resultId: 0, rows: values })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: values.length, truncated: false })
    await app.end()
  }
  const thousand = Array.from({ length: 1000 }, (_each, at) => [at, 'n'])

  it('has its statement written with what the rows behind the preview need, and nothing is said of it', async () => {
    const app = await startPage()
    await shows(app, csv, ['column0', 'column1'], thousand)
    await app.answer('skippedRows', { rows: 0, header: false })
    await app.answer('fileKeeping', { notes: [], reading: readWith(['sample_size = -1', 'header = false']) })
    expect(textOf(app)).toContain(`SELECT * FROM system.main.read_csv('${csv}')\nLIMIT 1000;\n`)
    expect(textOf(app)).toContain(`AS SELECT * FROM system.main.read_csv('${csv}', sample_size = -1, header = false);\n`)
    expect(app.notice()).toBeNull()
  })

  it('has what was left out above its rows in a comment, and is asked about also where all of it is shown', async () => {
    const app = await startPage()
    await shows(app, csv, ['id', 'name'], [[1, 'a']])
    await app.answer('skippedRows', { rows: 0, header: true, notes: ['A title.'] })
    await app.answer('fileKeeping', null)
    expect(textOf(app)).toContain('\n-- A title.\nSELECT * FROM')
    expect(textOf(app)).toContain(`AS SELECT * FROM system.main.read_csv('${csv}');\n`)
    expect(app.notice()).toBeNull()
  })

  it('has what a workbook lacks said, in the window and in the status bar, with a query that has it', async () => {
    const app = await startPage()
    const book = 'C:\\data\\book.xlsx'
    await shows(app, book, ['id'], [[1]])
    const reading = { options: ["range = 'A1:C3'"], whole: true, select: '* REPLACE (1 AS id)', notes: ['It has all cells.'] }
    await app.answer('fileKeeping', { notes: ['Cells are left out.'], lacks: 'cells were left out', reading })
    expect(app.notice()).toMatchObject({ text: '"book.xlsx": cells were left out. Click here for a query to try.', detail: expect.stringContaining('Cells are left out.'), error: false })
    expect(textOf(app)).toContain('\n-- Cells are left out.\n-- It has all cells.\nSELECT * FROM')
    expect(textOf(app)).toContain(`AS SELECT * REPLACE (1 AS id) FROM system.main.read_xlsx('${book}', range = 'A1:C3', stop_at_empty = false);\n`)
    await takeOffer(app)
    expect(textOf(app)).toContain(`\n-- It has all cells.\nSELECT * REPLACE (1 AS id) FROM system.main.read_xlsx('${book}', range = 'A1:C3', stop_at_empty = false)\nLIMIT 1000;\n`)
  })

  it('has no statement that would lose what it lacks where no way is known to read it', async () => {
    const app = await startPage()
    await shows(app, csv, ['id', 'name'], [[1, 'a']])
    await app.answer('skippedRows', { rows: 0, header: true })
    await app.answer('fileKeeping', { notes: ['Some are left out.'], lacks: 'some were left out', reading: null })
    expect(app.notice()?.text).toBe('"people.csv": some were left out.')
    expect(textOf(app)).toContain('-- Some are left out.')
    expect(textOf(app)).not.toContain('CREATE')
  })
})

describe('a file with nothing in it', () => {
  const shows = async (app: StartedPage, name: string): Promise<void> => {
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns: [{ name, type: 'VARCHAR', align: 'left' }] })
    await app.say({ type: 'resultEnd', tabId, runId, resultId: 0, rowCount: 0, truncated: false })
    await app.end()
  }

  it.each([['empty.csv', 'column0'], ['empty.json', 'json']])('is said to be empty: %s', async (name, column) => {
    const app = await startPage()
    await app.drop(`C:\\data\\${name}`)
    await shows(app, column)
    await app.answer('isBlank', true)
    expect(app.notice()).toMatchObject({ text: `"${name}" is empty.`, detail: expect.stringContaining('the column shown is not from it'), error: false })
  })

  it('is told from one with a column of that name, and from one with names alone', async () => {
    const app = await startPage()
    await app.drop(csv)
    await shows(app, 'column0')
    await app.answer('isBlank', false)
    expect(app.notice()).toBeNull()
    await app.drop(csv)
    await shows(app, 'id')
    expect(sentTypes(app).filter((type) => type === 'isBlank')).toHaveLength(1)
    expect(app.notice()).toBeNull()
  })
})

describe('a file the app is given that is not there', () => {
  it.each(['nosuch.csv', 'nosuch.sql', 'nosuch.duckdb', 'nosuch.png'])('is said not to be, by the path it was looked for at: %s', async (name) => {
    const app = await startPage({ main: { fileIsMissing: async () => true } })
    app.told.open!(`C:\\data\\${name}`, true)
    await settle()
    expect(app.notice()).toEqual({ text: `"${name}" was not found.`, detail: `C:\\data\\${name}`, error: true })
    expect(app.tabs()).toHaveLength(1)
    expect(sentTypes(app)).not.toContain('attach')
    expect(recentOf(app)).toEqual([])
  })

  it('is said beside what is wrong with one that is', async () => {
    const app = await startPage({ main: { fileIsMissing: async (path) => path.includes('nosuch') } })
    for (const name of ['people.csv', 'nosuch.sql', 'nosuch.csv']) app.told.open!(`C:\\data\\${name}`, true)
    await settle()
    expect(app.notice()?.text).toBe('"nosuch.sql" was not found. (and 1 more)')
    expect(app.runs()).toHaveLength(1)
  })
})

describe('files of kinds that are not opened', () => {
  it('are told of when the app is given them, as when they are dropped', async () => {
    const app = await startPage()
    await app.drop('C:\\x\\app.log')
    const dropped = app.notice()
    await app.command('newQuery')
    expect(app.notice()).toBeNull()
    app.told.open!('C:\\x\\app.log', true)
    await settle()
    expect(app.notice()).toEqual(dropped)
    expect(recentOf(app)).toEqual([])

    for (const name of ['old.xls', 'book.xlsb']) app.told.open!(`C:\\x\\${name}`, true)
    app.told.open!('C:\\data\\a.json', true)
    await settle()
    await app.end()
    expect(app.notice()).toMatchObject({ text: expect.stringMatching(/^Cannot open "old\.xls".*\(and 1 more\)/), detail: expect.stringContaining('book.xlsb') })
  })

  it('are told apart by whether there is a query to try', async () => {
    const app = await startPage()
    await app.drop('C:\\x\\old.xls')
    expect(app.notice()).toMatchObject({ text: 'Cannot open "old.xls": Excel 97-2003 workbooks cannot be read. Save it as .xlsx or .csv.', error: true })
    await app.click(app.one('.status-text button'))
    const buttons = (): (string | null)[] => [...app.host.querySelectorAll('.notice-detail button')].map((each) => each.textContent)
    expect(buttons()).toEqual(['Copy', 'Close'])
    await app.click(app.host.querySelectorAll('.notice-detail button')[1])

    await app.drop('C:\\x\\old.xls', 'C:\\x\\app.log', 'C:\\x\\data.dat')
    expect(app.notice()?.text).toMatch(/^Cannot open 3 of the files: .* Click here for a query to try\.$/)
    await app.click(app.one('.status-text button'))
    expect(buttons()).toEqual(['Open in New Query', 'Copy', 'Close'])
    await app.click(app.one('.notice-detail button'))
    expect(app.editor.handle.snapshot(app.active()).text).toBe(
      "SELECT * FROM read_csv('C:\\x\\app.log');\n\nSELECT * FROM read_csv('C:\\x\\data.dat');\n"
    )
    expect(app.runs()).toEqual([])
  })

  it('keep their query where another file of the drop had a problem too', async () => {
    const app = await startPage()
    await app.drop('C:\\x\\broken.duckdb', 'C:\\x\\app.log')
    await app.answer('attach', 'Not a database', false)
    expect(app.notice()?.text).toMatch(/^Could not open "broken\.duckdb".*\(and 1 more\) Click here for a query to try\.$/)
    await app.click(app.one('.status-text button'))
    await app.click(app.one('.notice-detail button'))
    expect(app.editor.handle.snapshot(app.active()).text).toBe("SELECT * FROM read_csv('C:\\x\\app.log');\n")
  })
})

it('the keyboard goes to the editor when Keyboard Shortcuts closes and what had it before has gone', async () => {
  const app = await startPage()
  await app.command('showShortcuts')
  const other = document.body.appendChild(document.createElement('button'))
  other.focus()
  other.remove()
  await app.click(app.one('.shortcuts-foot button'))
  expect(app.host.querySelector('.shortcuts')).toBeNull()
  expect(document.activeElement).toBe(app.one('.fake-editor'))
})
