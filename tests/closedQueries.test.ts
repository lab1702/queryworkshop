/** Reopen Closed Query: what is kept of the query windows that were closed, and how one comes back. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { closedQueries } from '../src/renderer/src/closedQueries'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState } from '../src/renderer/src/state/storage'
import { scriptFileName } from '../src/shared/files'

beforeEach(() => void vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } }))

const script = (path: string, sql = '') => ({ title: path, path, sql, database: 'memory', databaseFile: null, dirty: false })
const query = (sql: string) => ({ title: `${sql}.sql`, sql, database: 'memory', databaseFile: null, dirty: true })

describe('the closed queries kept', () => {
  it('come back last closed first, each once', () => {
    const closed = closedQueries()
    closed.add(query('a'))
    closed.add(script('b.sql'))
    expect(closed.take()).toEqual(script('b.sql'))
    expect(closed.take()).toEqual(query('a'))
    expect(closed.take()).toBeUndefined()
  })

  it('are the last ones, up to a number', () => {
    const closed = closedQueries({ most: 2 })
    for (const sql of ['a', 'b', 'c']) closed.add(query(sql))
    expect([closed.take(), closed.take(), closed.take()]).toEqual([query('c'), query('b'), undefined])
  })

  it('are no more than fit in the room for their text, but always the last one', () => {
    const closed = closedQueries({ mostCharacters: 10 })
    closed.add(query('aaaa'))
    closed.add(query('bbbb'))
    closed.add(query('cccc'))
    expect([closed.take(), closed.take(), closed.take()]).toEqual([query('cccc'), query('bbbb'), undefined])
    closed.add(query('d'))
    closed.add(query('longer than the room there is'))
    expect([closed.take(), closed.take()]).toEqual([query('longer than the room there is'), undefined])
  })
})

describe('the closed scripts, which are in their files', () => {
  it('are kept once each, however often they were closed', () => {
    const closed = closedQueries()
    for (const each of [query('a'), script('x.sql', 'old'), script('y.sql'), script('x.sql', 'new')]) closed.add(each)
    expect([closed.take(), closed.take(), closed.take(), closed.take()]).toEqual([script('x.sql', 'new'), script('y.sql'), query('a'), undefined])
  })

  it('go before a query whose text is nowhere else', () => {
    const closed = closedQueries({ most: 2 })
    for (const each of [query('a'), script('x.sql'), script('y.sql')]) closed.add(each)
    expect([closed.take(), closed.take(), closed.take()]).toEqual([script('y.sql'), query('a'), undefined])
    const small = closedQueries({ mostCharacters: 10 })
    for (const each of [query('aaaa'), script('x.sql', 'bbbb'), query('cccc')]) small.add(each)
    expect([small.take(), small.take(), small.take()]).toEqual([query('cccc'), query('aaaa'), undefined])
  })
})

describe('the news that a query was closed', () => {
  it('does not cover what the window then in front is busy with', () => {
    const notice = { text: 'Closed.', error: false }
    const two = reducer(initialState(), { type: 'newTab', id: 'second' })
    const [first] = two.tabs
    const close = { type: 'closeTab', id: 'second', replacementId: 'x', notice } as const
    expect(reducer(two, close).notice).toEqual(notice)
    expect(reducer({ ...two, tabs: [{ ...first, status: 'running' }, two.tabs[1]] }, close).notice).toBeNull()
  })
})

describe('a query window that is reopened', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, length: 0, key: () => null })
  })

  it('has its name, its database and that database’s file again, and uses up no number', () => {
    const before = initialState()
    const { sql: _sql, ...closed } = { ...query('a'), title: 'SQLQuery7.sql', database: 'sales', databaseFile: 'C:\\sales.duckdb' }
    const after = reducer(before, { type: 'reopenTab', id: 'again', closed })
    expect(after.activeId).toBe('again')
    expect(after.tabs.at(-1)).toMatchObject({ id: 'again', ...closed, file: null, status: 'idle', transaction: false })
    expect(after.nextNumber).toBe(before.nextNumber)
  })

  it.each([
    ['monthly.sql', 'monthly (2).sql', 'monthly (3).sql'],
    ['monthly', 'monthly (2)', 'monthly (3)'],
    // Of a preview of several files, which has no extension of its own.
    ['orders.csv and 1 more', 'orders.csv and 1 more (2)', 'orders.csv and 1 more (3)']
  ])('has a number where its name is taken, before the extension: %s', (title, second, third) => {
    const { sql: _sql, ...closed } = { ...query('a'), title }
    let state = initialState()
    for (const id of ['1', '2', '3']) state = reducer(state, { type: 'reopenTab', id, closed })
    expect(state.tabs.slice(-3).map((tab) => tab.title)).toEqual([title, second, third])
    // What Save As suggests has the extension once, and not that of a data file.
    expect(scriptFileName(second)).toBe(second.endsWith('.sql') ? second : `${second.replace('.csv', '')}.sql`)
  })
})
