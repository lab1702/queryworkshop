// @vitest-environment happy-dom
// Closing one query window that has a transaction open: Commit and Close, and what is said where the commit fails.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TRANSACTION_WARNING } from '../src/renderer/src/state/closing'
import type { CloseAnswer } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'
import type { StartedPage } from './helpers/page'

afterEach(stopPage)

/** A page whose first query window has a transaction open and a second in front, or only the first. */
async function withTransaction(answer: CloseAnswer, second = false) {
  const confirmClose = vi.fn(async (_name: string, _warnings: string[], _mayCommit?: boolean) => answer)
  const app = await startPage({ main: { confirmClose } })
  const id = app.active()
  await app.command('execute')
  await app.end({ transaction: true })
  if (second) await app.command('newQuery')
  return { app, id, confirmClose }
}

const closeButton = (app: StartedPage, id: string): Element =>
  app.host.querySelector(`.doc-tab:has([data-tab-id="${id}"]) .doc-tab-close`)!
const open = (app: StartedPage, id: string): boolean => app.tabs().some((tab) => tab.id === id)

describe('Commit and Close', () => {
  it('runs a COMMIT and nothing else, and closes the window once that has gone through', async () => {
    const { app, id, confirmClose } = await withTransaction('commit')
    app.editor.type(id, 'drop table precious')
    await app.command('closeQuery')
    expect(confirmClose).toHaveBeenCalledExactlyOnceWith('SQLQuery1.sql', [TRANSACTION_WARNING], true)
    expect(app.runs().slice(1).map(({ tabId, sql }) => [tabId, sql])).toEqual([[id, 'COMMIT;']])
    expect(open(app, id)).toBe(true)
    expect(app.sent.some(({ type }) => type === 'closeTab')).toBe(false)
    // Asked about no more while it is under way.
    await app.command('closeQuery')
    await app.end({ transaction: false })
    expect(confirmClose).toHaveBeenCalledOnce()
    expect(open(app, id)).toBe(false)
    expect(app.sent.at(-1)).toEqual({ type: 'closeTab', tabId: id })
  })

  it('keeps the window and says why when the commit fails, going to it where another is in front', async () => {
    const { app, id } = await withTransaction('commit', true)
    await app.click(closeButton(app, id))
    const { runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId: id, runId, severity: 'error', text: 'TransactionContext Error: Failed to commit: duplicate key "1"' })
    await app.end({ status: 'error', transaction: false })
    expect(app.active()).toBe(id)
    expect(app.sent.some(({ type }) => type === 'closeTab')).toBe(false)
    expect(app.notice()).toMatchObject({
      text: 'SQLQuery1.sql was not closed: the commit failed and the changes were rolled back: duplicate key "1"',
      error: true
    })
    expect(await app.messages()).toContainEqual(expect.stringContaining('Failed to commit: duplicate key'))
    // It can be closed now, as there is nothing left to lose.
    await app.command('closeQuery')
    expect(open(app, id)).toBe(false)
  })

  it('keeps the window when the commit is cancelled, or the engine stops with it', async () => {
    const { app, id } = await withTransaction('commit')
    await app.command('closeQuery')
    await app.end({ status: 'cancelled', transaction: true })
    expect(app.notice()?.text).toBe('SQLQuery1.sql was not closed: the commit was cancelled. Its transaction is still open.')
    await app.command('closeQuery')
    app.told.exited!('exit code 5')
    await settle()
    expect(open(app, id)).toBe(true)
    expect(app.notice()?.text).toMatch(/^SQLQuery1\.sql was not closed, as its transaction may not have been committed: The database engine stopped/)
  })

  it('says so when a cancel that came just before the COMMIT has made DuckDB abort the transaction', async () => {
    const { app } = await withTransaction('commit')
    await app.command('closeQuery')
    await app.end({ status: 'cancelled', transaction: true, transactionFailed: true })
    expect(app.notice()?.text).toBe(
      'SQLQuery1.sql was not closed: the commit was cancelled. DuckDB has aborted its transaction, and its changes are lost.'
    )
  })

  it('says that the changes were rolled back only where that is known', async () => {
    const { app, id } = await withTransaction('commit')
    await app.command('closeQuery')
    await app.end({ status: 'cancelled', transaction: false })
    expect(app.notice()?.text).toBe('SQLQuery1.sql was not closed: the commit was cancelled. Check whether its changes were kept.')
    await app.command('execute')
    await app.end({ transaction: true })
    await app.command('closeQuery')
    const { runId } = app.runs().at(-1)!
    await app.say({ type: 'message', tabId: id, runId, severity: 'error', text: 'IO Error: The drive is gone.' })
    await app.end({ status: 'error', transaction: false })
    expect(app.notice()?.text).toBe('SQLQuery1.sql was not closed: the commit failed: The drive is gone.')
  })

  it('is not offered for a transaction that has failed, nor while a query runs', async () => {
    const { app, id, confirmClose } = await withTransaction('cancel')
    await app.command('execute')
    await app.command('closeQuery')
    expect(confirmClose).toHaveBeenLastCalledWith('SQLQuery1.sql', ['This query window is running a query. Closing cancels it.'], false)
    await app.end({ status: 'error', transaction: true, transactionFailed: true })
    await app.command('closeQuery')
    expect(confirmClose).toHaveBeenLastCalledWith('SQLQuery1.sql', [expect.stringContaining('has failed')], false)
    expect(open(app, id)).toBe(true)
  })

  it('is not offered where several are closed together', async () => {
    const { app, id, confirmClose } = await withTransaction('close', true)
    app.host.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await settle()
    await app.click([...app.host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent?.startsWith('Close All'))!)
    expect(confirmClose).toHaveBeenCalledExactlyOnceWith('SQLQuery1.sql', [TRANSACTION_WARNING], false)
    expect(app.runs()).toHaveLength(1)
    expect(open(app, id)).toBe(false)
  })
})

it('Roll Back and Close commits nothing', async () => {
  const { app, id } = await withTransaction('close')
  await app.command('closeQuery')
  expect(app.runs()).toHaveLength(1)
  expect(open(app, id)).toBe(false)
})
