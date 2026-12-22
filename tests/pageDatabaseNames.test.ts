// Which database names the page takes for one: those that differ in the case of a letter, and those kept for the
// databases still being reopened.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reservedDatabases } from '../src/renderer/src/state/databaseLists'
import { reducer } from '../src/renderer/src/state/reducer'
import { initialState } from '../src/renderer/src/state/storage'
import type { SavedDatabase, UnavailableDatabase } from '../src/renderer/src/state/model'
import { databaseChoices } from '../src/renderer/src/toolbar'
import { stubStorage } from './helpers/storage'

let ids = 0
beforeEach(() => {
  stubStorage()
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

describe('database names that differ only in the case of a letter other than A to Z', () => {
  it('are two databases to the database box, which shows the one the window is in', () => {
    // DuckDB lets "Äpfel" and "äpfel" be two databases; toLowerCase took the second for the first.
    expect(databaseChoices(['memory', 'Äpfel', 'äpfel'], 'äpfel')).toEqual({
      names: ['memory', 'Äpfel', 'äpfel'],
      value: 'äpfel'
    })
    // One that differs from a listed one only in A to Z is that one.
    expect(databaseChoices(['memory', 'Äpfel'], 'ÄPFEL')).toEqual({ names: ['memory', 'Äpfel'], value: 'Äpfel' })
    // And one that is not listed is shown as it is, not as another database.
    expect(databaseChoices(['memory', 'Äpfel'], 'äpfel')).toEqual({ names: ['äpfel', 'memory', 'Äpfel'], value: 'äpfel' })
  })

  it('are two databases when one is gone for good: only the windows in it are moved', () => {
    let state = initialState()
    state = reducer(state, { type: 'newTab', id: 'upper', database: 'Äpfel' })
    state = reducer(state, { type: 'newTab', id: 'shouted', database: 'ÄPFEL' })
    state = reducer(state, { type: 'newTab', id: 'lower', database: 'äpfel' })
    state = reducer(state, { type: 'databaseDetached', name: 'Äpfel', home: 'memory' })
    const databases = Object.fromEntries(state.tabs.map((t) => [t.id, t.database]))
    expect(databases).toMatchObject({ upper: 'memory', shouted: 'memory', lower: 'äpfel' })
  })
})

describe('names kept while databases are reopened', () => {
  const sales: SavedDatabase = { name: 'sales', path: 'D:\\work\\sales.duckdb', readOnly: false }
  const stock: SavedDatabase = { name: 'stock', path: 'D:\\work\\stock.duckdb', readOnly: true }

  it('reserves the name of a database still being reopened', () => {
    // Before its reopening has failed, it is not yet listed as not available.
    expect(reservedDatabases([], [sales], new Set())).toEqual([{ name: 'sales', path: sales.path }])
  })

  it('lists each file once, and not one the user has forgotten', () => {
    const unavailable: UnavailableDatabase[] = [{ ...sales, path: 'd:\\WORK\\sales.duckdb', error: 'gone' }]
    expect(reservedDatabases(unavailable, [sales, stock], new Set([stock.path]))).toEqual([
      { name: 'sales', path: 'd:\\WORK\\sales.duckdb' }
    ])
  })
})
