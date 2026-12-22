// @vitest-environment happy-dom
// What the page does as a run starts and shows once it is over: the statement run by itself, a plan refused in a
// transaction, a transaction that has failed, the time, and what is announced.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(() => {
  stopPage()
  vi.restoreAllMocks()
})

const announced = (app: StartedPage): string => app.one('.status-bar [role="status"]').textContent!
const bar = (app: StartedPage, item: string): { text: string; title: string } => {
  const { textContent, title } = app.one(`.status-item.${item}`)
  return { text: textContent!, title }
}

describe('Execute Statement', () => {
  it('asks the editor for the statement at the cursor, by the key and by its own menus, and F5 does not', async () => {
    const app = await startPage()
    const asked: (boolean | undefined)[] = []
    app.editor.handle.getRunText = ((statement?: boolean) => {
      asked.push(statement)
      return { sql: 'select 2', pieces: [{ line: 1, script: 3 }], script: 'select 1;\n\nselect 2' }
    }) as typeof app.editor.handle.getRunText
    expect(await app.press('Enter', { ctrlKey: true })).toBe(false)
    await app.end()
    app.editor.props().onAppCommand!('executeStatement')
    await settle()
    await app.end()
    await app.press('F5')
    expect(asked).toEqual([true, true, false])
    expect(app.runs()[0]).toMatchObject({ sql: 'select 2', pieces: [{ line: 1, script: 3 }] })
  })

  it('is not run by its key in a text box of the page, also where the menu hears of the key as well', async () => {
    const app = await startPage({ main: { platform: 'darwin' } })
    app.one<HTMLElement>('.explorer input').focus()
    await app.press('Enter', { metaKey: true })
    await app.command('executeStatement')
    expect(app.runs()).toEqual([])
    app.one<HTMLElement>('.tree-row').focus()
    await app.press('Enter', { metaKey: true })
    expect(app.runs()).toHaveLength(1)
  })

  it('shows the plan too when that is asked for', async () => {
    const app = await startPage()
    await app.command('toggleActualPlan')
    await app.command('executeStatement')
    expect(app.runs()[0].plan).toBe('actual')
  })

  it('says how to run the statement where a reload let go of the selection', async () => {
    const app = await startPage()
    app.editor.handle.getRunText = () => ({ sql: '', unselected: true })
    await app.command('executeStatement')
    expect(app.runs()).toEqual([])
    expect(app.notice()?.text).toMatch(/or do this again to run the statement the cursor is in\.$/)
  })
})

describe('a run with nothing to run', () => {
  it('is said, in place of what the run before ended with, until the next action', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.end()
    expect(app.status()).toBe('Query executed successfully.')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    app.editor.handle.getRunText = () => ({ sql: '   ', pieces: [], script: 'select 1;\n   \nselect 2' })
    for (const command of ['execute', 'executeStatement', 'estimatedPlan'] as const) {
      await app.command(command)
      expect(app.notice()).toEqual({ text: `Nothing was ${command === 'estimatedPlan' ? 'planned' : 'run'}: only blanks are selected.`, error: false })
    }
    app.editor.handle.getRunText = () => ({ sql: ' \n' })
    await app.command('execute')
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(app.notice()).toEqual({ text: 'Nothing was run: this query window is empty.', error: false })
    expect(app.runs()).toHaveLength(1)
  })
})

describe('the editor', () => {
  it('is told that a run or a plan starts, by whatever starts it, and not that one was refused', async () => {
    const app = await startPage()
    const { runStarts } = app.editor.handle
    await app.command('execute')
    expect(runStarts).toHaveBeenCalledTimes(1)
    await app.command('execute')
    expect(runStarts).toHaveBeenCalledTimes(1)
    await app.end()
    await app.click(app.button('Estimated Plan'))
    expect(runStarts).toHaveBeenCalledTimes(2)
    await app.end()
    app.editor.props().onExecute!()
    await settle()
    expect(runStarts).toHaveBeenCalledTimes(3)
  })
})

describe('an estimated plan in a transaction', () => {
  it('is refused with the results still there', async () => {
    const app = await startPage()
    await app.result([[7]])
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('estimatedPlan')
    expect(app.runs()).toHaveLength(2)
    expect(app.notice()).toMatchObject({ text: 'No plan: this query window has an open transaction. Commit it or roll it back first.', error: true })
    expect(await app.messages()).toEqual([])
    await app.command('execute')
    await app.end({ transaction: true, transactionFailed: true, status: 'error' })
    await app.command('estimatedPlan')
    expect(app.runs()).toHaveLength(3)
    expect(app.notice()?.text).toBe('No plan: this query window has a failed transaction. Run ROLLBACK first.')
  })

  it('is said in the same words when only the engine knew of the transaction', async () => {
    const app = await startPage({ transactions: null })
    await app.command('estimatedPlan')
    await app.end({ status: 'error', refused: true, transaction: true })
    expect(app.notice()?.text).toBe('No plan: this query window has an open transaction. Commit it or roll it back first.')
    expect(app.items()).toContain('Open transaction')
    await app.command('newQuery')
    await app.command('previousQuery')
    expect(app.status()).toBe('Connected.')
  })
})

describe('a transaction that has failed', () => {
  it('is told apart from an open one in the bar, on the tab and in the list of queries', async () => {
    const app = await startPage()
    await app.command('execute')
    await app.end({ status: 'error', transaction: true, transactionFailed: true })
    const { text, title } = bar(app, 'is-transaction')
    expect(text).toBe('Failed transaction')
    expect(title).toContain('ROLLBACK')
    expect(title).not.toContain('COMMIT')
    expect(app.one('.doc-tab-title').title).toBe('SQLQuery1.sql\nFailed transaction')
    expect(app.one('.doc-tab-transaction').getAttribute('aria-label')).toBe('Failed transaction')
    await app.command('newQuery')
    await app.click(app.one('.doc-tab-list'))
    expect(app.one('[role="menuitem"]').textContent).toBe('SQLQuery1.sql (failed transaction)')
    await app.press('Escape')
    await app.command('previousQuery')
    await app.command('execute')
    await app.end({ transaction: true })
    expect(bar(app, 'is-transaction').text).toBe('Open transaction')
  })

  it('is known after a reload', async () => {
    const saved = { tabs: ['q', 'r'].map((id) => ({ id, title: id, database: 'memory' })), activeId: 'q', nextNumber: 2 }
    const app = await startPage({ stored: { 'queryworkshop.tabs': JSON.stringify(saved) }, transactions: null })
    await app.say({ type: 'transactions', tabIds: ['q', 'r'], failed: ['q'] })
    expect([...app.host.querySelectorAll('.doc-tab-transaction')].map((mark) => mark.getAttribute('aria-label'))).toEqual([
      'Failed transaction',
      'Open transaction'
    ])
  })
})

describe('the time of a run', () => {
  it('is said in full once it has ended, in the bar and under the messages', async () => {
    const app = await startPage()
    expect(bar(app, 'is-clock').text).toBe('00:00:00')
    await app.command('execute')
    expect(bar(app, 'is-clock').text).toMatch(/^00:00:0\d$/)
    expect(app.host.querySelector('.message-time')).toBeNull()
    const { tabId, runId } = app.runs()[0]
    await app.say({ type: 'message', tabId, runId, severity: 'info', text: 'Commands completed successfully.' })
    await app.end({ elapsedMs: 1968 })
    expect(bar(app, 'is-clock')).toEqual({ text: '1.96 s', title: 'Time taken: 1.96 s (1,968 ms)' })
    await app.messages()
    expect(app.one('.messages-body').lastElementChild!.textContent).toBe('Total time: 1.96 s')
    await app.command('execute')
    await app.end({ elapsedMs: 28 })
    expect(bar(app, 'is-clock')).toEqual({ text: '28 ms', title: 'Time taken: 28 ms' })
  })
})

describe('what is announced', () => {
  it('is one summary once the run is over, and whatever else the bar says', async () => {
    const app = await startPage()
    const heard: string[] = []
    const region = app.one('.status-bar [role="status"]')
    const watch = new MutationObserver(() => {
      if (heard.at(-1) !== region.textContent) heard.push(region.textContent!)
    })
    watch.observe(region, { subtree: true, childList: true, characterData: true })
    await app.result([[1], [2]], { truncated: true })
    await app.command('execute')
    const { tabId, runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'Catalog Error: no such table\n\nLINE 1: x' })
    await app.end({ status: 'error' })
    watch.disconnect()
    expect(heard).toEqual([
      'Executing query…',
      'Query executed successfully. 2 rows, cut off.',
      'Executing query…',
      'Query completed with errors. Catalog Error: no such table'
    ])
    // The bar itself says it as before.
    expect(app.status()).toBe('Query completed with errors.')
    await app.command('reopenQuery')
    expect(announced(app)).toBe('There is no closed query to reopen.')
    expect(app.host.querySelectorAll('.status-bar [role="status"]')).toHaveLength(1)
  })

  it('is said of a run once, and not again as other news goes away', async () => {
    const app = await startPage()
    const fails = async (): Promise<void> => {
      await app.command('execute')
      const { tabId, runId } = app.runs().at(-1)!
      await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'Catalog Error: no such table' })
      await app.end({ status: 'error' })
    }
    const formats = async (): Promise<void> => {
      app.editor.props().onFormatted({ changed: true, problems: [] })
      await settle()
      expect(announced(app)).toBe('Formatted.')
    }
    const whole = 'Query completed with errors. Catalog Error: no such table'
    await fails()
    expect(announced(app)).toBe(whole)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await formats()
    vi.advanceTimersByTime(4_100)
    await settle()
    expect(announced(app)).toBe('')
    // To be seen it is there again.
    expect(app.status()).toBe('Query completed with errors.')
    // The next run is another, also when it ends the same way.
    await fails()
    expect(announced(app)).toBe(whole)
    // One that ends while other news is there has yet to be said.
    await app.command('execute')
    await formats()
    await app.end()
    vi.advanceTimersByTime(4_100)
    await settle()
    expect(announced(app)).toBe('Query executed successfully.')
  })

  it('names each grid of several', async () => {
    const app = await startPage()
    const names = (): (string | null)[] => [...app.host.querySelectorAll('[role="grid"]')].map((grid) => grid.getAttribute('aria-label'))
    await app.command('execute')
    const { tabId, runId } = app.runs()[0]
    const columns = [{ name: 'a', type: 'INTEGER', align: 'right' as const }]
    await app.say({ type: 'resultStart', tabId, runId, resultId: 0, columns })
    expect(names()).toEqual(['Query result'])
    await app.say({ type: 'resultStart', tabId, runId, resultId: 1, columns })
    expect(names()).toEqual(['Result 1', 'Result 2'])
    await app.end()
    expect(names()).toEqual(['Result 1 of 2', 'Result 2 of 2'])
  })
})

describe('an error in Messages', () => {
  it.each([
    ['taller than the pane, from its start', 900, 'start'],
    ['that fits, wherever it is', 40, 'nearest']
  ])('is brought into view %s', async (_which, height, block) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(height)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => undefined)
    const app = await startPage()
    await app.command('execute')
    const { tabId, runId } = app.runs()[0]
    await app.say({ type: 'message', tabId, runId, severity: 'error', text: 'Binder Error: long' })
    scrolled.mockClear()
    await app.end({ status: 'error' })
    const at = scrolled.mock.contexts.findIndex((element) => (element as Element).matches('.message.is-error'))
    expect(scrolled.mock.calls[at]).toEqual([{ block }])
  })
})
