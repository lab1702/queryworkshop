/** What is said of a run that did not go through all of its script: for an error, for a cancel, or as there was nothing to run. */
import { DuckDBConnection } from '@duckdb/node-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withConflict } from '../src/renderer/src/openTransactions'
import { blankTab } from '../src/renderer/src/state/model'
import { EngineSession } from '../src/engine/session'
import type { Conflict, RunEvent, RunRequest } from '../src/shared/protocol'
import { end, errors, inSession, messages, planCount, texts } from './helpers/engineSession'

let session: EngineSession
const { run, start, count, settled } = inSession(() => session)

beforeEach(async () => {
  session = await EngineSession.open(':memory:', { rowLimit: Number.MAX_SAFE_INTEGER })
})
afterEach(async () => {
  session.cancelAll()
  await settled()
  session.close()
})

describe('an error that stops a script', () => {
  const AFTER = 'The script stopped here: nothing after this statement was run.'
  const left = async (sql: string, more: Partial<RunRequest> = {}): Promise<string[]> => {
    const events = await run(sql, 'tab', more)
    expect(end(events).status).toBe('error')
    return messages(events, 'info').filter((text) => text.startsWith('The script stopped'))
  }

  it('is followed by what was not run, of its batch or of those after it', async () => {
    const batches = await run("create table t(i int)\nGO\nselect error('boom')\nGO\ninsert into t values (1)")
    expect(texts(batches).slice(-2)).toEqual([expect.stringContaining('boom'), AFTER])
    expect(await count('t')).toBe(0)
    expect(await left("select error('boom'); select 1")).toEqual([AFTER])
    expect(await left("select 1; select error('boom'); select 1")).toEqual([AFTER])
    expect(await left("select error('boom'); select 1", { plan: 'actual' })).toEqual([AFTER])
    expect(await left("select error('boom'); select 1", { pieces: [{ line: 1, script: 7 }] })).toEqual([AFTER])
  })

  it('says of a batch that cannot be read that none of it was run', async () => {
    expect(await left('select 1; selct 2')).toEqual(['The script stopped here: none of it was run.'])
    expect(await left('selct 1\nGO\nselect 2')).toEqual(['The script stopped here: none of it was run.'])
    expect(await left('select 1\nGO\nselect 2; selct 3\nGO\nselect 4')).toEqual(['The script stopped here: nothing in this batch or after it was run.'])
    expect(await left('select 1\nGO\nselct 3')).toEqual(['The script stopped here: nothing in this batch was run.'])
  })

  it('has nothing after it where nothing was left out', async () => {
    await run('create table t(i int)')
    for (const sql of ["select error('boom')", "select 1; select error('boom');", "select 1\nGO\nselect error('boom')\nGO\n-- the end", 'selct 1']) {
      expect(await left(sql), sql).toEqual([])
    }
    // Run by DuckDB as several statements, of which the first fails.
    expect(await left('pivot nosuch on i using sum(i)')).toEqual([])
    expect(await left('pivot nosuch on i using sum(i); select 1')).toEqual([AFTER])
  })

  it('is not said to stop estimated plans, which go on', async () => {
    expect(await left('select nope; select 1', { plan: 'estimated' })).toEqual([])
  })

  it('begins with what kind of error it is, also one of the parser', async () => {
    for (const plan of [undefined, 'estimated', 'actual'] as const) expect(errors(await run('selct 1', 'tab', { plan }))[0]).toMatch(/(^|\n)Parser Error: /)
    expect(errors(await run('selct 1'))[0]).toMatch(/^Parser Error: syntax error at or near "selct"/)
    expect((await session.format('selct 1')).problems[0].text).toMatch(/^Parser Error: /)
  })
})

describe('a cancelled script', () => {
  const LONG = 'create table made as select count(*) n from range(100000000000)'
  type Said = Extract<RunEvent, { type: 'message' }>
  const last = (events: RunEvent[]): Said => events.filter((event): event is Said => event.type === 'message').at(-1)!

  /** Cancels a run as soon as DuckDB says how far it is with the statement at `line`, which it does only while that is under way. */
  async function cancelledUnderWay(sql: string, line?: number, pieces?: RunRequest['pieces']): Promise<RunEvent[]> {
    const events: RunEvent[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: 'long', sql, pieces }, (event) => {
      events.push(event)
      if (event.type === 'progress' && event.percent !== null && event.line === line) session.cancel('tab', 'long')
    })
    expect(end(events).status).toBe('cancelled')
    return events
  }

  it('says in which statement it was stopped, with its place', async () => {
    const events = await cancelledUnderWay(`create table z as select 1 i;\nupdate z set i = 2;\n  ${LONG};\ndrop table z`, 3)
    expect(last(events)).toMatchObject({ text: 'Query was cancelled by user, in the statement at line 3.', place: { line: 3, column: 3 } })
  })

  it('names the line of the script where a selection or a later batch was run', async () => {
    const events = await cancelledUnderWay(`select 1\nGO\n${LONG}`, 13, [{ line: 1, script: 11 }])
    expect(last(events)).toMatchObject({ text: 'Query was cancelled by user, in the statement at line 13.', place: { line: 13, column: 1 } })
  })

  it('has no line where there is one statement', async () => {
    const said = last(await cancelledUnderWay(`-- long\n${LONG}`))
    expect(said.text).toBe('Query was cancelled by user.')
    expect(said.place).toBeUndefined()
  })

  it('names the query whose rows were arriving, and not the statement after it', async () => {
    const events: RunEvent[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: 'rows', sql: 'select 1;\nselect * from range(100000000);\nselect 3' }, (event) => {
      events.push(event)
      if (event.type === 'rows' && event.resultId === 1) session.cancel('tab', 'rows')
    })
    expect(last(events).text).toBe('Query was cancelled by user, in the statement at line 2.')
  })

  it('says before which statement it stopped where none was under way, also at the next batch', async () => {
    await run('create table t(i int)', 'other')
    for (const between of [';\n\n', '\nGO\n-- next\n']) {
      const { events, done } = start('tab', `insert into t values (1)${between}drop table t`, 'between')
      const push = events.push.bind(events)
      events.push = (event) => {
        if (event.type === 'message' && event.text === '(1 row affected)') session.cancel('tab', 'between')
        return push(event)
      }
      await done
      const line = between.includes('GO') ? 4 : 3
      expect(last(events)).toMatchObject({ text: `Query was cancelled by user, before the statement at line ${line}.`, place: { line, column: 1 } })
    }
    expect(await count('t')).toBe(2)
  })
})

it('does not say of a cancel that came while the next batch was read that it was before the statement that had just run', async () => {
  const read = Object.getOwnPropertyDescriptor(DuckDBConnection.prototype, 'extractStatements')!.value as DuckDBConnection['extractStatements']
  const reading = vi.spyOn(DuckDBConnection.prototype, 'extractStatements').mockImplementation(function (this: DuckDBConnection, sql) {
    if (sql.includes('selct')) session.cancel('tab', 'reading')
    return read.call(this, sql)
  })
  try {
    const { events, done } = start('tab', 'select 1\nGO\nselct 2', 'reading')
    await done
    expect(texts(events)).toEqual(['(1 row)', 'Query was cancelled by user, before the statement at line 3.'])
  } finally {
    reading.mockRestore()
  }
})

describe('a script with no statement in it', () => {
  const COMMENTS = 'there are only comments here.'
  it('is not said to have succeeded', async () => {
    for (const sql of ['-- CREATE TABLE people AS SELECT 1;', '/* one */\nGO\n-- two', '  -- a;\n;']) {
      const events = await run(sql)
      expect(texts(events), sql).toEqual([`Nothing was run: ${COMMENTS}`])
      expect(end(events)).toMatchObject({ status: 'ok', nothing: `Nothing was run: ${COMMENTS}` })
    }
    expect(texts(await run(';\nGO'))).toEqual(['Nothing was run: there is no statement here.'])
  })

  it('has no plan of either kind', async () => {
    const estimated = await run('-- nothing', 'tab', { plan: 'estimated' })
    // And not also how many plans there are, which is none.
    expect(texts(estimated)).toEqual([`Nothing was planned: ${COMMENTS}`])
    expect(end(estimated).nothing).toBe(`Nothing was planned: ${COMMENTS}`)
    const actual = await run('-- nothing', 'tab', { plan: 'actual' })
    expect(end(actual).nothing).toBe(`Nothing was run: ${COMMENTS}`)
    expect(texts(actual)).not.toContain('Commands completed successfully.')
  })

  it('is told from one whose statement says nothing', async () => {
    const events = await run('-- made\ncreate table t(i int)')
    expect(texts(events)).toEqual(['Commands completed successfully.'])
    expect(end(events).nothing).toBeUndefined()
  })
})

describe('estimated plans that not every statement has', () => {
  it('are known by the end of the run', async () => {
    await run('create table t(i int); create schema s2')
    const unplanned = async (sql: string): Promise<[number, boolean | undefined]> => {
      const events = await run(sql, 'tab', { plan: 'estimated' })
      return [planCount(events), end(events).unplanned]
    }
    expect(await unplanned('select * from t; select 1')).toEqual([2, undefined])
    expect(await unplanned('use memory.s2; select * from k')).toEqual([0, true])
    expect(await unplanned('select * from t; use memory.s2; select * from k')).toEqual([1, true])
    expect(await unplanned('select * from t; pivot t on i using sum(i)')).toEqual([1, true])
    expect(await unplanned('pragma version; select 1')).toEqual([1, true])
  })

  it('come with how to go on after a USE, where something follows it', async () => {
    const key = process.platform === 'darwin' ? 'Cmd' : 'Ctrl'
    const way = `Run it first (${key}+Enter runs the statement the cursor is in), then select what follows it and press ${key}+L.`
    for (const sql of ['use memory; select 1', 'use memory\nGO\nselect 1']) expect(texts(await run(sql, 'tab', { plan: 'estimated' }))[0]).toContain(way)
    expect(texts(await run('select 1; use memory', 'tab', { plan: 'estimated' }))[0]).not.toContain(way)
  })
})

describe('a change that another transaction is in the way of', () => {
  const conflictOf = async (sql: string, tabId = 'mine'): Promise<Conflict | undefined> => {
    const events = await run(sql, tabId)
    expect(errors(events), sql).toHaveLength(1)
    return events.flatMap((event) => (event.type === 'message' && event.severity === 'error' ? [event.conflict] : []))[0]
  }

  beforeEach(async () => {
    await run('create table t(id int, x int); insert into t values (1, 1), (2, 2)', 'setup')
  })

  it('comes with the query windows that have one open', async () => {
    await run('begin; update t set x = 5 where id = 1', 'theirs')
    await run('begin; select 1', 'reader')
    await run('select 1', 'idle')
    expect(await conflictOf('update t set x = 6 where id = 1')).toEqual({ tabIds: ['theirs', 'reader'], own: false })
    expect(await conflictOf('begin; update t set x = 6 where id = 1')).toEqual({ tabIds: ['theirs', 'reader'], own: true })
    await run('rollback', 'mine')
    // They keep what they had.
    expect(errors(await run('commit', 'theirs'))).toEqual([])
    expect(errors(await run('update t set x = 6 where id = 1', 'mine'))).toEqual([])
  })

  it('is known in each way DuckDB words it', async () => {
    await run('begin; alter table t add column y int', 'theirs')
    for (const sql of [
      'alter table t add column z int',
      'insert into t values (3, 3)',
      'update t set x = 4',
      'delete from t',
      'drop table t',
      'create index i on t(x)'
    ]) {
      expect(await conflictOf(sql), sql).toEqual({ tabIds: ['theirs'], own: false })
    }
    await run('rollback; begin; delete from t where id = 1', 'theirs')
    expect(await conflictOf('delete from t')).toEqual({ tabIds: ['theirs'], own: false })
  })

  it("is not told of an index on rows that the window's own transaction has updated", async () => {
    await run('begin; select 1', 'reader')
    expect(await conflictOf('begin; update t set x = 7; create index i on t(x)')).toBeUndefined()
    await run('rollback', 'mine')
    await run('begin; update t set x = 8', 'theirs')
    expect(await conflictOf('create index i on t(x)')).toEqual({ tabIds: ['reader', 'theirs'], own: false })
  })

  it('is told of a COMMIT that fails for one that is over', async () => {
    await run('begin; insert into t values (7, 7)', 'mine')
    await run('alter table t add column y int', 'theirs')
    expect(await conflictOf('commit')).toEqual({ tabIds: [], own: true })
  })

  it('is no other error of a transaction', async () => {
    expect(await conflictOf('rollback')).toBeUndefined()
    expect(await conflictOf("select error('TransactionContext Error: Conflict on update!')")).toBeUndefined()
  })

  it('is said with the names of those windows, and what to do', () => {
    const tabs = ['a', 'b', 'c'].map((id, index) => blankTab(id, index + 1))
    const said = (conflict: Conflict): string => withConflict('TransactionContext Error: Conflict on update!', conflict, tabs)
    const start =
      'TransactionContext Error: Conflict on update!\n\nHint: another transaction has changed the same rows or table. DuckDB does not wait for it as SQL Server does.'
    expect(said({ tabIds: ['b'], own: false })).toBe(
      `${start} SQLQuery2.sql has a transaction open: commit it or roll it back there, and then run this again.`
    )
    expect(said({ tabIds: ['b', 'c'], own: true })).toBe(
      `${start} SQLQuery2.sql and SQLQuery3.sql have transactions open: commit them or roll them back there, and then run all of this transaction again.`
    )
    expect(said({ tabIds: [], own: false })).toBe(`${start} If a query is running in another window, let it end, and then run this again.`)
  })
})
