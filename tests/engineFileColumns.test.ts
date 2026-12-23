/** The columns of the files a query window's runs have read, as the engine learns them for completion. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { filesIn } from '../src/engine/filesRead'
import { EngineSession } from '../src/engine/session'
import type { FileColumns } from '../src/shared/fileSources'
import { end, pathInSql, profiled, quoted } from './helpers/engineSession'

let dir: string
let session: EngineSession
let csv: string
let runCounter = 0

/** Runs a script in a query window and learns what the engine then does, as it does after the end of a run. */
async function learnt(sql: string, tabId = 'tab', plan?: 'estimated'): Promise<FileColumns> {
  const trace = await session.run({ type: 'run', tabId, runId: `run-${++runCounter}`, sql, plan }, () => undefined)
  await session.catalog()
  return session.learnFiles(trace.files ?? [])
}
/** Those columns, by how each file is written. */
const names = (files: FileColumns): string[][] => Object.values(files).map((columns) => columns.map(({ name, type }) => `${name} ${type}`))
const COLUMNS = ['id BIGINT', 'Ship Date DATE']

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-file-columns-'))
  csv = join(dir, 'orders.csv')
  writeFileSync(csv, 'id,Ship Date\n1,2024-05-01\n')
  session = await EngineSession.open(':memory:')
})

afterEach(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('the columns of a file', () => {
  it('are learnt once a run has read it, by how it is written', async () => {
    expect(await learnt(`select * from ${quoted(csv)}`)).toEqual({
      [quoted(csv)]: [
        { name: 'id', type: 'BIGINT', nullable: true },
        { name: 'Ship Date', type: 'DATE', nullable: true }
      ]
    })
    expect(names(await learnt(`create table t as select * from read_csv(${quoted(csv)}, all_varchar := true)`))).toEqual([['id VARCHAR', 'Ship Date VARCHAR']])
    expect(names(await learnt(`select 1; from ${quoted(csv)} select count(*); select * from read_csv(${quoted(csv)}, header = false)`))).toHaveLength(2)
    expect(names(await learnt(`with x as (select * from ${quoted(csv)}) select * from x`))).toEqual([COLUMNS])
  })

  it('are not learnt of one that no statement has read', async () => {
    expect(await learnt(`select * from nowhere; select * from ${quoted(csv)}`)).toEqual({})
    expect(await learnt(`select * from ${quoted(join(dir, 'missing.csv'))}`)).toEqual({})
    // Its plan alone is asked for.
    expect(await learnt(`select * from ${quoted(csv)}`, 'tab', 'estimated')).toEqual({})
    expect(await learnt(`create macro m() as table select * from ${quoted(csv)}`)).toEqual({})
    // The statements before one that fails have run.
    expect(names(await learnt(`select * from ${quoted(csv)}; select * from nowhere`))).toEqual([COLUMNS])
  })

  it('are learnt again when the file has changed', async () => {
    const sql = `select * from ${quoted(csv)}`
    expect(names(await learnt(sql))).toEqual([COLUMNS])
    expect(names(await learnt(sql))).toEqual([COLUMNS])
    writeFileSync(csv, 'other,names,here\n1,2,3\n')
    expect(names(await learnt(sql))).toEqual([['other BIGINT', 'names BIGINT', 'here BIGINT']])
  })

  it('are those of the file the window means by a relative path', async () => {
    mkdirSync(join(dir, 'b'))
    writeFileSync(join(dir, 'b', 'orders.csv'), 'other\n1\n')
    expect(names(await learnt(`set file_search_path = ${quoted(dir)}; select * from 'orders.csv'`))).toEqual([COLUMNS])
    expect(names(await learnt(`set file_search_path = ${quoted(join(dir, 'b'))}; select * from 'orders.csv'`, 'other'))).toEqual([['other BIGINT']])
    // It is the setting there was as the statement ran that counts.
    expect(names(await learnt(`select * from 'orders.csv'; set file_search_path = ${quoted(join(dir, 'b'))}`))).toEqual([COLUMNS])
  })

  it('are not learnt where a table, a view or a macro has the name', async () => {
    const path = pathInSql(csv)
    expect(await learnt(`create table "${path}" as select 1 as z; select * from '${path}'`)).toEqual({})
    expect(await learnt(`drop table "${path}"; create temp view "${path}" as select 1 as z; select * from '${path}'`)).toEqual({})
    expect(await learnt(`drop view "${path}"; with "${path}" as (select 1 as z) select * from '${path}'`)).toEqual({})
    expect(await learnt(`create macro read_csv(x) as table select 1 as z; select * from read_csv('${path}')`)).toEqual({})
  })

  it('are not learnt where a table of that name is in a transaction that is still open', async () => {
    const path = pathInSql(csv)
    expect(await learnt(`begin; create table "${path}" as select 1 as z`)).toEqual({})
    expect(await learnt(`select * from '${path}'`)).toEqual({})
    await learnt('rollback')
    expect(names(await learnt(`select * from '${path}'`))).toEqual([COLUMNS])
  })

  it('leave the transaction and the profile of the window as they are', async () => {
    const profile = join(dir, 'profile.json')
    const sql = `select id from ${quoted(csv)}`
    await learnt(`pragma enable_profiling = 'json'; pragma profiling_output = ${quoted(profile)}`)
    await learnt(sql)
    expect(profiled(profile)).toContain(sql)
    await learnt('pragma disable_profiling')
    await learnt(`begin; create table t(i integer); select * from ${quoted(csv)}`)
    const events: string[] = []
    await session.run({ type: 'run', tabId: 'tab', runId: 'commit', sql: 'commit; select * from t' }, (event) => {
      if (event.type === 'runEnd') events.push(event.status)
    })
    expect(events).toEqual(['ok'])
  })

  it('hold up neither a run that writes the file nor the end of the app', async () => {
    const trace = await session.run({ type: 'run', tabId: 'tab', runId: 'read', sql: `select * from ${quoted(csv)}` }, () => undefined)
    const learning = session.learnFiles(trace.files ?? [])
    const events: Parameters<typeof end>[0] = []
    await session.run({ type: 'run', tabId: 'other', runId: 'write', sql: `copy (select 1 as z) to ${quoted(csv)}` }, (event) => events.push(event))
    expect(end(events).status).toBe('ok')
    await learning
    const last = session.learnFiles(trace.files ?? [])
    session.cancelAll()
    expect(await last).toEqual({})
  })
})

describe('the files a script reads', () => {
  const found = (sql: string): string[] => filesIn(sql).map((source) => source.sql)

  it('are those named where a table can be', () => {
    expect(found("select 'a.csv' from t where x = 'b.csv'")).toEqual([])
    expect(found("select * from 'a.csv' a join 'b.parquet' b on true")).toEqual(["'a.csv'", "'b.parquet'"])
    expect(found("select * from (select * from read_json('a.json'))")).toHaveLength(1)
    expect(found("insert into t select * from 'a.csv'")).toEqual(["'a.csv'"])
  })

  it('are none at an address or on the network, which would be asked for again', () => {
    for (const path of ['https://example.com/a.csv', 's3://bucket/a.parquet', 'hf://datasets/a.csv', '\\\\server\\share\\a.csv', '//server/share/a.csv']) {
      expect(found(`select * from '${path}'`), path).toEqual([])
      expect(found(`select * from read_csv(['a.csv', '${path}'])`), path).toEqual([])
    }
  })

  it('are none that the script does not say in full', () => {
    for (const sql of ['select * from read_csv(getvariable(\'f\'))', "select * from read_csv('a' || '.csv')", 'select * from read_csv(?)']) {
      expect(found(sql), sql).toEqual([])
    }
  })
})
