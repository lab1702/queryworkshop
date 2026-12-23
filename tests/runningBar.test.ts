// @vitest-environment happy-dom
// What the status bar shows while something runs, is being cancelled or is saved as Parquet, its colour under other
// news, and which of several results a count, a save or a message is of.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineEvent, ResultSource } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

const CANCELLING = 'Cancelling query…'
const SAVING = 'Running the query again to save its result as Parquet…'
const colour = (app: StartedPage): string => app.one('.status-bar').className.replace('status-bar status-', '')
const announced = (app: StartedPage): string => app.one('.status-bar [role="status"]').textContent!
const clock = (app: StartedPage): string => app.one('.status-item.is-clock').textContent!
const rowCount = (app: StartedPage): { text: string; title: string } => {
  const { title } = app.one('.status-item.is-rows')
  const item = app.one('.status-item.is-rows').cloneNode(true) as HTMLElement
  // Of the two words for after the number, the style sheet shows the one there is room for.
  item.querySelector('.status-alone')?.remove()
  return { text: item.textContent!, title }
}
const cancels = (app: StartedPage): string[] => app.sent.flatMap((each) => (each.type === 'cancel' ? [each.runId] : []))
const progress = (app: StartedPage, runId: string, percent: number | null, line?: number): Promise<void> =>
  app.say({ type: 'progress', tabId: app.active(), runId, percent, ...(line ? { line } : {}) } as EngineEvent)

const parquet = { startExport: async () => ({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' }) }
const source = { sql: 'select 1' } as ResultSource
const saveId = (app: StartedPage): string => app.sent.flatMap((each) => (each.type === 'exportParquet' ? [each.runId] : [])).at(-1)!

/** Runs a script that gives results with so many rows each, and ends it unless told not to. */
async function results(app: StartedPage, counts: number[], ends = true): Promise<void> {
  await app.command('execute')
  const { tabId, runId } = app.runs().at(-1)!
  for (const [resultId, count] of counts.entries()) {
    await app.say({ type: 'resultStart', tabId, runId, resultId, columns: [{ name: 'a', type: 'INTEGER', align: 'right' }], source })
    await app.say({ type: 'rows', tabId, runId, resultId, rows: Array.from({ length: count }, (_, row) => [row]) })
    await app.say({ type: 'resultEnd', tabId, runId, resultId, rowCount: count, truncated: false })
    await app.say({ type: 'message', tabId, runId, severity: 'info', text: `(${count} rows)`, place: { line: 2 * resultId + 1, column: 1 } })
  }
  if (ends) await app.end()
}
const useGrid = async (app: StartedPage, index: number): Promise<void> => {
  app.host.querySelectorAll<HTMLElement>('[role="grid"]')[index].focus()
  await settle()
}

describe('the colour of the bar', () => {
  it('is not that of a failed run while it says something else, and is again after, without the run being told again', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.end({ status: 'error' })
    expect(colour(app)).toBe('error')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    app.editor.props().onFormatted({ changed: true, problems: [] })
    await settle()
    expect([app.status(), colour(app)]).toEqual(['Formatted.', 'news'])
    vi.advanceTimersByTime(4_100)
    await settle()
    expect([app.status(), colour(app), announced(app)]).toEqual(['Query completed with errors.', 'error', ''])
  })

  it('stays that of a problem, and that of a run that goes on', async () => {
    const app = await startPage()
    await app.command('saveResults')
    expect(colour(app)).toBe('error')
    await app.command('execute')
    app.editor.props().onFormatted({ changed: true, problems: [] })
    await settle()
    expect([app.status(), colour(app)]).toEqual(['Formatted.', 'running'])
  })
})

describe('Cancel', () => {
  it.each([
    ['the button', (app: StartedPage) => app.click(app.button('Cancel Executing Query'))],
    ['the menu', (app: StartedPage) => app.command('cancel')],
    ['the key', async (app: StartedPage) => void (await app.press('Pause', { altKey: true, code: 'Pause' }))]
  ])('by %s is said at once and until the run ends, and can be asked for again', async (_how, cancel) => {
    const app = await startPage()
    await app.command('execute')
    const { runId } = app.runs()[0]
    await progress(app, runId, 40)
    await cancel(app)
    expect([app.status(), announced(app), colour(app)]).toEqual([CANCELLING, CANCELLING, 'running'])
    expect(app.button('Cancel Executing Query').disabled).toBe(false)
    await app.click(app.button('Cancel Executing Query'))
    expect(cancels(app)).toEqual([runId, runId])
    // It had run to its end all the same, and the next one is not said to be cancelled.
    await app.end()
    expect(app.status()).toBe('Query executed successfully.')
    await app.command('execute')
    expect(app.status()).toBe('Executing query…')
  })

  it('is said over a problem that was there, and only in its own window', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.command('saveResults')
    expect(app.notice()?.error).toBe(true)
    await app.command('cancel')
    expect(app.status()).toBe(CANCELLING)
    await app.command('newQuery')
    expect(app.status()).toBe('Connected.')
    await app.command('previousQuery')
    expect(app.status()).toBe(CANCELLING)
    await app.end({ status: 'cancelled' })
    expect(app.status()).toBe('Query was cancelled.')
  })

  it('is said of an estimated plan and of a save as Parquet too, and not of the next one', async () => {
    const app = await startPage({ main: parquet })
    await app.command('estimatedPlan')
    await app.command('cancel')
    expect(app.status()).toBe(CANCELLING)
    await app.end({ status: 'cancelled' })
    await app.result([[1]], {}, source)
    await app.command('saveResults')
    await app.command('cancel')
    expect(app.status()).toBe(CANCELLING)
    expect(cancels(app).at(-1)).toBe(saveId(app))
    await app.answer('exportParquet', { rows: 0, cancelled: true })
    expect(app.status()).toBe('Saving the results was cancelled.')
    await app.command('saveResults')
    expect(app.status()).toBe(SAVING)
  })
})

describe('what is said of a cancelled script', () => {
  const cancelled = { type: 'message', severity: 'info', text: 'Query was cancelled by user, in the statement at line 3.', place: { line: 3, column: 1 } } as const

  it('goes to the statement from its line, and is not taken for a count', async () => {
    const app = await startPage()
    await results(app, [2, 5], false)
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ ...cancelled, tabId, runId })
    await app.end({ status: 'cancelled' })
    expect(await app.messages()).toEqual(['(2 rows) line 1', '(5 rows) line 3', cancelled.text])
    const places = [...app.host.querySelectorAll<HTMLElement>('.message-place')]
    expect(places.map((place) => [place.textContent, place.tabIndex])).toEqual([['line 1', 0], ['line 3', -1], ['line 3', 0]])
    await app.click(places[2])
    expect(app.editor.handle.goTo).toHaveBeenLastCalledWith(cancelled.place, undefined)
  })

  it('leaves the line of an error a stop of the Tab key after several counts too', async () => {
    const app = await startPage()
    await results(app, [2, 5], false)
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'No.\n\nLINE 5: x\n        ^', place: { line: 5, column: 1 } })
    await app.end({ status: 'error' })
    expect([...app.host.querySelectorAll<HTMLElement>('.message-place')].map((place) => place.tabIndex)).toEqual([0, -1, 0])
  })

  it('has its line also where there is one count or none, which then has none', async () => {
    const app = await startPage()
    await results(app, [2], false)
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ ...cancelled, tabId, runId })
    await app.end({ status: 'cancelled' })
    expect(await app.messages()).toEqual(['(2 rows)', cancelled.text])
    expect([...app.host.querySelectorAll('.message-place')].map((place) => place.textContent)).toEqual(['line 3'])
  })
})

describe('a save as Parquet', () => {
  it('runs: in the colour, the time and the mark of its tab, and then the last run is there again', async () => {
    const app = await startPage({ main: parquet })
    await app.result([[1]], {}, source)
    await app.command('execute')
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    await app.end({ elapsedMs: 65_000 })
    await app.result([[1]], {}, source)
    // Long after that run.
    now.mockReturnValue(9_000_000)
    await app.command('saveResults')
    expect([app.status(), colour(app), clock(app)]).toEqual([SAVING, 'running', '00:00:00'])
    expect(app.tabs()[0].running).toBe(true)
    expect(app.one('.doc-tab-title').title).toContain('\nExecuting')
    expect(app.one('.doc-tab-running').getAttribute('aria-label')).toBe('Executing')
    await app.command('newQuery')
    await app.click(app.one('.doc-tab-list'))
    expect(app.one('[role="menuitem"]').textContent).toBe('SQLQuery1.sql (executing)')
    await app.press('Escape')
    // Its time goes on while another window is in front.
    now.mockReturnValue(9_012_000)
    await app.command('previousQuery')
    expect(clock(app)).toBe('00:00:12')
    await app.answer('exportParquet', { rows: 1, cancelled: false })
    expect([colour(app), clock(app), app.tabs()[0].running]).toEqual(['news', '1 ms', false])
  })
})

describe('the progress of a run', () => {
  it('is shown and not announced, with the line of its statement in a script, and goes with the statement', async () => {
    const app = await startPage()
    await app.command('execute')
    const { runId } = app.runs()[0]
    await progress(app, runId, 42)
    expect([app.status(), app.one('.status-text').title, announced(app)]).toEqual(['Executing query… 42%', 'Executing query… 42%', 'Executing query…'])
    await progress(app, runId, 7, 12)
    expect(app.status()).toBe('Executing query… 7% of the statement at line 12')
    await progress(app, runId, null)
    expect(app.status()).toBe('Executing query…')
    await progress(app, runId, 50)
    await progress(app, 'another', 60)
    expect(app.status()).toBe('Executing query… 50%')
    await app.end()
    await app.command('execute')
    expect(app.status()).toBe('Executing query…')
  })

  it('is shown of a save as Parquet', async () => {
    const app = await startPage({ main: parquet })
    await app.result([[1]], {}, source)
    await app.command('saveResults')
    await progress(app, app.runs()[0].runId, 11)
    expect(app.status()).toBe(SAVING)
    await progress(app, saveId(app), 30)
    expect([app.status(), announced(app)]).toEqual([`${SAVING} 30%`, SAVING])
  })
})

describe('one of several results', () => {
  it('has its own count in the bar once its grid is used, beside that of all', async () => {
    const app = await startPage()
    await results(app, [3, 1, 256])
    expect(rowCount(app)).toEqual({ text: '260 rows', title: '260 rows' })
    await useGrid(app, 1)
    expect(rowCount(app)).toEqual({ text: 'Result 2: 1 row, 260 in all', title: 'Result 2: 1 row, 260 in all' })
    await useGrid(app, 0)
    expect(rowCount(app).text).toBe('Result 1: 3 rows, 260 in all')
    await results(app, [5])
    await useGrid(app, 0)
    expect(app.one('.status-item.is-rows').textContent).toBe('5 rows')
  })

  it('is named in what is asked for a save of it, and in what is said of that', async () => {
    const startExport = vi.fn(async () => ({ id: 1, path: 'C:\\r.csv' }) as { id: number | null; path: string; part?: string })
    const app = await startPage({ main: { startExport } })
    await results(app, [3, 1])
    await useGrid(app, 1)
    await app.command('saveResults')
    expect(startExport).toHaveBeenLastCalledWith('results.csv', { number: 2, count: 2 })
    expect(app.status()).toBe('Saved result 2 of 2 (1 row) to "r.csv" in C:\\.')
    startExport.mockResolvedValue({ id: null, path: 'C:\\r.parquet', part: 'C:\\r.part' })
    await app.command('saveResults')
    await app.answer('exportParquet', { rows: 1, cancelled: false })
    expect(app.status()).toBe('Ran the query again and saved result 2 of 2 (1 row) to "r.parquet" in C:\\.')
    await app.command('saveResults')
    await app.answer('exportParquet', 'IO Error: The disk is full.', false)
    expect(app.status()).toBe('Could not save result 2 of 2 to "r.parquet": The disk is full.')
    await results(app, [3])
    await app.command('saveResults')
    expect(startExport).toHaveBeenLastCalledWith('results.csv', undefined)
  })

  it('is saved under the name of its query window, from the menu and from its grid', async () => {
    const startExport = vi.fn(async () => null)
    const stored = {
      'queryworkshop.tabs': JSON.stringify({
        tabs: [{ id: 'q', title: 'monthly revenue.sql', database: 'memory', file: { path: 'C:\\monthly revenue.sql', encoding: 'utf8' }, dirty: true }],
        activeId: 'q',
        nextNumber: 2
      }),
      'queryworkshop.sql.q': 'select 1'
    }
    const app = await startPage({ stored, main: { startExport } })
    await results(app, [3, 1])
    await useGrid(app, 1)
    await app.command('saveResults')
    expect(startExport).toHaveBeenLastCalledWith('monthly revenue (result 2).csv', { number: 2, count: 2 })
    await results(app, [3])
    app.one('[role="grid"] .grid-cell').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await settle()
    startExport.mockClear()
    await app.click([...app.host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent!.startsWith('Save Results As'))!)
    expect(startExport).toHaveBeenLastCalledWith('monthly revenue.csv', undefined)
  })
})

describe('the counts in Messages', () => {
  const lines = (app: StartedPage): HTMLElement[] => [...app.host.querySelectorAll<HTMLElement>('.message-place')]

  it('go to their statements where there are several, and are one stop of the Tab key', async () => {
    const app = await startPage()
    await results(app, [3, 1, 2])
    expect(await app.messages()).toEqual(['(3 rows) line 1', '(1 rows) line 3', '(2 rows) line 5'])
    expect(lines(app).map((line) => [line.getAttribute('role'), line.tabIndex])).toEqual([['link', 0], ['link', -1], ['link', -1]])
    await app.click(lines(app)[1])
    expect(app.editor.handle.goTo).toHaveBeenLastCalledWith({ line: 3, column: 1 }, undefined)
    lines(app)[0].focus()
    await app.press('ArrowDown')
    await app.press('ArrowDown')
    expect(document.activeElement).toBe(lines(app)[2])
    // From the last the key is left to the pane, to scroll.
    expect(await app.press('ArrowDown')).toBe(true)
    await app.press('Enter')
    expect(app.editor.handle.goTo).toHaveBeenLastCalledWith({ line: 5, column: 1 }, undefined)
    await app.press('ArrowUp')
    expect(document.activeElement).toBe(lines(app)[1])
  })

  it('are text to select by a double click, which goes to the place of an error only', async () => {
    const app = await startPage()
    await results(app, [3, 1], false)
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'No.\n\nLINE 5: x\n        ^', place: { line: 5, column: 1 } })
    await app.end({ status: 'error' })
    await app.messages()
    const [count, , error] = app.host.querySelectorAll('.message')
    const twice = async (message: Element): Promise<void> => {
      message.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      await settle()
    }
    await twice(count)
    expect(app.editor.handle.goTo).not.toHaveBeenCalled()
    await twice(error)
    expect(app.editor.handle.goTo).toHaveBeenLastCalledWith({ line: 5, column: 1 }, undefined)
  })

  it('are only counts where there is one', async () => {
    const app = await startPage()
    await results(app, [3])
    expect(await app.messages()).toEqual(['(3 rows)'])
    expect(lines(app)).toEqual([])
  })
})
