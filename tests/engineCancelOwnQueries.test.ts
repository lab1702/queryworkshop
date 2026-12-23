/** A cancel that lands on a query of Query Workshop’s own, and not on the statement of the user’s it is meant for. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { end, inSession, texts } from './helpers/engineSession'

let session: EngineSession
const { run, start, value, settled } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:')
})

afterEach(async () => {
  session.cancelAll()
  await settled()
  session.close()
})

describe('a cancel that lands on a query of Query Workshop’s own', () => {
  it('still stops a statement that changes data before it runs', async () => {
    await run('create table log(t timestamptz)', 'setup')
    // The time zone is asked just before a statement whose result has a TIMESTAMPTZ. A cancel that arrives
    // meanwhile interrupts that question, which swallows the interrupt, and not the INSERT.
    const { conditions } = session as unknown as { conditions: { timeZone: (connection: unknown) => Promise<string | null> } }
    const timeZone = conditions.timeZone.bind(conditions)
    conditions.timeZone = async (connection) => {
      session.cancel('tab', 'A')
      return timeZone(connection)
    }
    const { events, done } = start('tab', 'insert into log values (now()) returning t', 'A')
    await done
    expect(end(events).status).toBe('cancelled')
    expect(await value('select count(*)::int from log')).toBe(0)
  })
})

describe('a cancel while actual plans are being set up', () => {
  /** Has the `nth` start of profiling be cancelled under it, as a cancel landing on its settings is. */
  function cancelProfiling(nth: number, runId: string): void {
    const { profiling } = session as unknown as { profiling: { start: (connection: unknown) => Promise<string> } }
    const start = profiling.start.bind(profiling)
    let calls = 0
    profiling.start = async (connection) => {
      if (++calls < nth) return start(connection)
      session.cancel('tab', runId)
      throw new Error('INTERRUPT Error: Interrupted!')
    }
  }

  it('is not reported as plans that are not available, as the run starts', async () => {
    cancelProfiling(1, 'A')
    const { events, done } = start('tab', 'select 1', 'A', { plan: 'actual' })
    await done
    expect(end(events).status).toBe('cancelled')
    expect(texts(events).join('\n')).not.toMatch(/Actual plans are not available/)
  })

  it('is not reported as plans that are not available, after an EXPLAIN ANALYZE', async () => {
    cancelProfiling(2, 'A')
    const { events, done } = start('tab', 'explain analyze select 1; select 2', 'A', { plan: 'actual' })
    await done
    expect(end(events).status).toBe('cancelled')
    expect(texts(events).join('\n')).not.toMatch(/Actual plans are not available/)
  })
})
