// @vitest-environment happy-dom
// Data files in the page: picked in Open Database, given to the app, shown as one column for rows that differ in
// length, and files of other kinds, for which there is a query to try or a word on what to save them as.
import { afterEach, describe, expect, it } from 'vitest'
import type { CellValue } from '../src/shared/protocol'
import { attached, settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const csv = 'C:\\data\\people.csv'
const recentOf = (app: StartedPage): unknown => JSON.parse(app.kept.get('queryworkshop.recent') ?? '[]')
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
  const gives = async (app: StartedPage, names: string[], values: CellValue[][], resultId = 0): Promise<void> => {
    const { tabId, runId } = app.runs().at(-1)!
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
    expect(app.editor.handle.snapshot(app.active()).text).toBe(`SELECT * FROM system.main.read_csv('${csv}', null_padding = true)\nLIMIT 1000;\n`)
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
    expect(app.notice()?.text).toMatch(/^"people\.csv" was read as one column/)
  })

  it('is not said over a problem, of a run that failed, or of a query of the user', async () => {
    const app = await startPage()
    await app.drop(csv, 'C:\\data\\app.log')
    await gives(app, ['id,name,city'], rows)
    await app.end()
    expect(app.notice()?.text).toMatch(/^Cannot open "app\.log"/)

    await app.drop(csv)
    await gives(app, ['id,name,city'], rows)
    await app.end({ status: 'error' })
    expect(app.notice()).toBeNull()

    await app.command('execute')
    await gives(app, ['id,name,city'], rows)
    await app.end()
    expect(app.notice()).toBeNull()
  })
})

describe('files of kinds that are not opened', () => {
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
