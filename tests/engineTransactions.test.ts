/** Which query windows are inside a transaction, when that is asked, and how a failed one ends. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, errors, inSession, rowsOf, texts } from './helpers/engineSession'

let dir: string
let session: EngineSession
const { run, start, count, holdAdmin, settled } = inSession(() => session)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-transactions-'))
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  session.cancelAll()
  await settled()
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('asking whether a tab is in a transaction', () => {
  it('does not make the tab look busy while it waits for an attach', async () => {
    await run('select 1')
    const release = holdAdmin()
    const asked = session.openTransaction('tab')
    // A run in the tab is not refused: it waits for the attach, as it would anyway.
    const next = start('tab', 'select 42')
    release()
    await next.done
    expect(texts(next.events)).not.toContain('A query is already running in this tab.')
    expect(rowsOf(next.events)).toEqual([[42]])
    expect(await asked).toBe(false)
  })

  it('does not make a detach queued behind it see a query running', async () => {
    const { name } = await session.attach({ path: join(dir, 'x.duckdb'), readOnly: false, create: true })
    await run('select 1')
    const release = holdAdmin()
    const asked = session.openTransaction('tab')
    const detached = session.detach(name)
    release()
    await expect(detached).resolves.toBeUndefined()
    expect(await asked).toBe(false)
  })

  it('answers at once while an attach is under way, so the end of a run is not held back', async () => {
    await run('begin')
    const release = holdAdmin()
    try {
      const answer = await Promise.race([
        session.openTransaction('tab'),
        new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 2000))
      ])
      expect(answer).toBe(true)
    } finally {
      release()
    }
  })

  it('waits for a detach or a USE that is going through the tabs’ connections', async () => {
    await run('begin')
    const internals = session as unknown as {
      admin: (task: () => Promise<void>) => Promise<void>
      holdTabs: () => Promise<void>
    }
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    let holding = (): void => undefined
    const holds = new Promise<void>((resolve) => (holding = resolve))
    const task = internals.admin(async () => {
      await internals.holdTabs.call(session)
      holding()
      await held
    })
    await holds
    let answered = false
    const asked = session.openTransaction('tab').then((answer) => {
      answered = true
      return answer
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(answered).toBe(false)
    release()
    await task
    expect(await asked).toBe(true)
  })
})

describe('which query windows are inside a transaction, as a page that has just connected is told', () => {
  it("does not wait for a run the new page asked for, and leaves that window to the run's own end", async () => {
    expect(end(await run('begin', 'kept')).status).toBe('ok')
    expect(end(await run('select 1', 'busy')).status).toBe('ok')
    const before = session.askedSoFar()
    // A long query of the new page, in a window kept through the reload.
    const running = run('begin; select count(*) from range(400000000) t(i) where i % 7 = 3', 'busy')
    let answered: string[] | undefined
    const asked = session.tabsInTransaction(before).then((tabIds) => (answered = tabIds))
    // Whichever is first, however slow the machine.
    await Promise.race([asked, running])
    expect(answered).toEqual(['kept'])
    // The engine asks as the run ends, and says so with its end.
    expect(end(await running).status).toBe('ok')
    expect(await session.openTransaction('busy')).toBe(true)
    // Asked with no mark, the window is waited for, as before.
    expect((await session.tabsInTransaction()).sort()).toEqual(['busy', 'kept'])
  })

  it('still waits for a run asked for before the mark', async () => {
    expect(end(await run('select 1', 'busy')).status).toBe('ok')
    const running = run('begin; select count(*) from range(200000000) t(i) where i % 7 = 3', 'busy')
    const asked = session.tabsInTransaction(session.askedSoFar())
    expect(end(await running).status).toBe('ok')
    expect(await asked).toEqual(['busy'])
  })
})

describe('a transaction that has failed', () => {
  const ABORTED = expect.stringContaining('DuckDB has aborted the transaction that is open in this query window.')

  it('is said once, after the error that made it fail, and known until it is rolled back', async () => {
    const failed = await run('begin; select * from nope')
    expect(texts(failed).at(-1)).toEqual(ABORTED)
    expect(errors(failed)).toHaveLength(1)
    expect(await session.openTransaction('tab')).toBe(true)
    expect(session.transactionFailed('tab')).toBe(true)
    // DuckDB says so itself from then on.
    expect(texts(await run('select 1'))).toEqual([expect.stringContaining('Current transaction is aborted')])
    await run('rollback')
    expect(await session.openTransaction('tab')).toBe(false)
    expect(session.transactionFailed('tab')).toBe(false)
  })

  it('is not said of one that is healthy, nor where there is none', async () => {
    expect(texts(await run('select * from nope'))).toEqual([expect.stringContaining('nope')])
    await run('begin')
    expect(await session.openTransaction('tab')).toBe(true)
    expect(session.transactionFailed('tab')).toBe(false)
    // One that DuckDB cannot read, of which it runs nothing, ends it as well.
    expect(texts(await run('selec 1'))).toEqual([expect.stringContaining('syntax error'), ABORTED])
  })

  it('is told by an estimated plan that is refused, which says it was', async () => {
    expect(end(await run('begin')).refused).toBeUndefined()
    const refused = await run('select 1', 'tab', { plan: 'estimated' })
    expect(end(refused)).toMatchObject({ status: 'error', refused: true })
    expect(texts(refused)).toHaveLength(1)
  })
})

describe('COMMIT of a failed transaction', () => {
  it('is reported as the rollback DuckDB made of it, and stops the script there', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(end(await run('begin; insert into t values (1), (2)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')

    const committed = await run('commit; insert into t values (3)', 'b')
    expect(end(committed).status).toBe('error')
    expect(texts(committed)).not.toContain('Commands completed successfully.')
    expect(errors(committed)).toEqual([expect.stringContaining('DuckDB rolled it back instead of committing it')])
    // The transaction is over, and the statement after the COMMIT was not run.
    expect(await session.openTransaction('b')).toBe(false)
    expect(await count('t')).toBe(0)
  })

  it('says nothing more of a COMMIT or END of a healthy transaction, or of a ROLLBACK of a failed one', async () => {
    expect(end(await run('create table t(i int)', 'a')).status).toBe('ok')
    expect(texts(await run('begin; insert into t values (1); commit', 'b')).slice(-1)).toEqual(['(1 row affected)'])
    expect(end(await run('begin transaction; insert into t values (2); end transaction', 'b')).status).toBe('ok')
    expect(await count('t')).toBe(2)
    expect(end(await run('begin; insert into t values (3)', 'b')).status).toBe('ok')
    expect(end(await run('select * from nope', 'b')).status).toBe('error')
    const rolledBack = await run('rollback', 'b')
    expect(end(rolledBack).status).toBe('ok')
    expect(texts(rolledBack)).toEqual(['Commands completed successfully.'])
    expect(await count('t')).toBe(2)
  })
})
