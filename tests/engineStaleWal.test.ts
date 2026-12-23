/** Opening a database file whose .wal file does not fit it, which makes DuckDB give up on every other database as well. */
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { EngineSession } from '../src/engine/session'
import { errorText } from '../src/shared/text'
import { eachInMemory, end, inSession, quoted, rowsOf } from './helpers/engineSession'
import { bytesOf, makeOwnWal, makeStaleWal } from './helpers/staleWal'

let dir: string
let session: EngineSession
const { run } = inSession(() => session)

eachInMemory('stale-wal', (opened, folder) => ([session, dir] = [opened, folder]), () => session)

const attach = (path: string, more: object = {}): Promise<unknown> => session.attach({ path, readOnly: false, create: false, ...more })
const names = async (): Promise<string[]> => (await session.catalog()).map(({ name }) => name)

describe('a database file with a .wal file of another copy of it', () => {
  it('is not opened, whichever way, says which file to move, and changes nothing', async () => {
    const path = join(dir, 'shop.duckdb')
    await makeStaleWal(path)
    const before = bytesOf(path)
    await run('create table kept as select 42 as a')
    await attach(join(dir, 'other.duckdb'), { create: true })
    for (const readOnly of [false, true]) {
      const why = await attach(path, { readOnly }).then(() => 'opened', errorText)
      expect(why).toContain(`"${path}" was not opened`)
      expect(why).toContain(`move "${path}.wal" to another folder`)
    }
    expect(bytesOf(path)).toEqual(before)
    // All else goes on.
    expect(await names()).toEqual(['memory', 'other'])
    expect(rowsOf(await run('select a from kept'))).toEqual([[42]])
    expect(await session.isInvalidated()).toBe(false)
    // As it says: neither file is held, and the database opens without the other.
    renameSync(`${path}.wal`, join(dir, 'moved.wal'))
    await attach(path)
    expect(rowsOf(await run('select count(*)::int from shop.t'))).toEqual([[0]])
  })
})

describe('a database file with a .wal file of its own', () => {
  it.each([false, true])('is opened with what is in that (read-only: %s)', async (readOnly) => {
    const path = join(dir, 'own.duckdb')
    await makeOwnWal(path)
    await attach(path, { readOnly })
    expect(rowsOf(await run('select a from own.t'))).toEqual([[2]])
    expect(end(await run('insert into own.t values (3)')).status).toBe(readOnly ? 'error' : 'ok')
  })

  it('is reopened in the other mode with it', async () => {
    const path = join(dir, 'shop.duckdb')
    await makeOwnWal(path)
    await attach(path, { readOnly: true })
    expect(rowsOf(await run('select a from shop.t'))).toEqual([[2]])
    await session.setReadOnly('shop', false)
    expect(end(await run('insert into shop.t values (3)')).status).toBe('ok')
    expect(await session.isInvalidated()).toBe(false)
  })

  it('fails as before where it cannot be opened for another reason', async () => {
    const path = join(dir, 'text.duckdb')
    writeFileSync(path, 'no database')
    writeFileSync(`${path}.wal`, 'nor this')
    await expect(attach(path)).rejects.toThrow(/not a valid DuckDB database/)
    // A new one beside a .wal that was left behind is DuckDB's to make or not, and does no other harm.
    writeFileSync(join(dir, 'new.duckdb.wal'), 'left behind')
    await attach(join(dir, 'new.duckdb'), { create: true }).catch(() => undefined)
    expect(await session.isInvalidated()).toBe(false)
  })

  it('is opened by a script with its key, which has nothing to do with this', async () => {
    const path = join(dir, 'locked.duckdb')
    expect(end(await run(`attach ${quoted(path)} as locked (encryption_key 'abc'); create table locked.t(a int)`)).status).toBe('ok')
    expect(end(await run('detach locked')).status).toBe('ok')
    await expect(attach(path)).rejects.toThrow(/encrypt/i)
    expect(existsSync(path)).toBe(true)
  })
})

describe('a DuckDB that has given up', () => {
  it('is known by what it answers, and has no transaction open', async () => {
    const path = join(dir, 'shop.duckdb')
    await makeStaleWal(path)
    await run('begin', 'other')
    expect(await session.openTransaction('other')).toBe(true)
    // An error that only reads like one of that kind.
    expect(end(await run(`select error('FATAL Error: made up')`)).status).toBe('error')
    expect(await session.isInvalidated()).toBe(false)
    expect(end(await run(`attach ${quoted(path)} as shop`)).status).toBe('error')
    expect(await session.isInvalidated()).toBe(true)
    expect(await session.openTransaction('tab')).toBe(false)
    expect(await session.openTransaction('other')).toBe(false)
  })
})
