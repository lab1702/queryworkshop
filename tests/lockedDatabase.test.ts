/**
 * How often a SQLite file that another program has locked is waited for. DuckDB waits seconds for the lock each time, three
 * times here, so this is apart from the other tests of databases that cannot be read, to run at the same time as they do.
 */
import { describe, expect, it } from 'vitest'
import type { EngineSession } from '../src/engine/session'
import { touchedBy } from '../src/engine/touched'
import { attachesSqlite, eachUnreadable, shown, sqlite } from './helpers/unreadable'

let session: EngineSession
const { ran, run, attached } = eachUnreadable((opened) => {
  session = opened
})

describe.skipIf(!attachesSqlite)('a SQLite file that cannot be read', () => {
  it('is waited for once when locked, and read again as soon as a run has touched it once let go of', { timeout: 90_000 }, async () => {
    const path = await attached()
    expect(shown(await session.catalog())).toEqual({ memory: [], lite: ['one'] })
    const { utilityConnection } = session as unknown as { utilityConnection: { runAndReadAll: (sql: string) => Promise<unknown> } }
    const real = utilityConnection.runAndReadAll.bind(utilityConnection)
    let failures = 0
    utilityConnection.runAndReadAll = async (sql) => {
      try {
        return await real(sql)
      } catch (error) {
        failures++
        throw error
      }
    }
    const other = new sqlite!.DatabaseSync(path)
    try {
      other.exec('BEGIN EXCLUSIVE')
      await run('create table two (a int)')
      const asked = performance.now()
      expect(shown(await session.catalog())).toEqual({ memory: ['two'], lite: expect.stringMatching(/locked/) })
      // Each wait on the lock takes seconds, and everything else that reads the catalog or formats waits with it.
      expect(failures).toBe(1)
      // DuckDB waits some seven seconds for each of its lists that takes the file in: it is asked in one.
      expect(performance.now() - asked).toBeLessThan(10_000)

      // A run that names it but fails on the lock shows that the lock is still there: it is not waited for again.
      // What the statements before did is shown all the same.
      const { problems, trace } = await ran('create table memory.five (a int); select count(*) from lite.one')
      expect(problems).toEqual([expect.stringMatching(/database is locked/)])
      expect(touchedBy(trace)({ name: 'memory', options: [] })).toBe(true)
      const again = performance.now()
      expect(shown(await session.catalog({ touched: touchedBy(trace) }))).toEqual({ memory: ['five', 'two'], lite: expect.stringMatching(/locked/) })
      expect(performance.now() - again).toBeLessThan(2_000)
      expect(failures).toBe(1)

      // Nor after a run that was cancelled while it waited on the lock. The cancel does not end the wait, and
      // the run ends with it, without the lock's error.
      const cancelled = await ran('select count(*) from lite.one', 1_000)
      expect(cancelled).toMatchObject({ problems: [], status: 'cancelled' })
      const afterCancel = performance.now()
      expect(shown(await session.catalog({ touched: touchedBy(cancelled.trace) }))).toMatchObject({ lite: expect.stringMatching(/locked/) })
      expect(performance.now() - afterCancel).toBeLessThan(2_000)
      expect(failures).toBe(1)
    } finally {
      other.exec('COMMIT')
      other.close()
    }
    // A run that leaves it alone does not have it asked again, also where a column is called by its name...
    expect(shown(await session.catalog({ touched: touchedBy(await run('create table three (a int); select 0 as lite')) }))).toMatchObject({
      lite: expect.stringMatching(/locked/)
    })
    // ...but one that writes to it does, and the tree shows what it wrote, also where a later statement fails
    // with an error that has the word lock in it.
    const { problems, trace } = await ran('create table lite.four (a int); select lock from lite.four')
    expect(problems).toEqual([expect.stringMatching(/column "lock" not found/)])
    expect(shown(await session.catalog({ touched: touchedBy(trace) }))).toEqual({ memory: ['five', 'three', 'two'], lite: ['four', 'one'] })
    expect(failures).toBe(1)
  })
})
