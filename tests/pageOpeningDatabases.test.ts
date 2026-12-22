// A database file that is opened: what is said of it, the mode it is opened in, and whether the query window it was
// opened from is moved to it.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttachResult } from '../src/shared/protocol'
import {
  attachNotice,
  loadChosenReadOnly,
  movesToOpened,
  readOnlyChoice,
  recentAttachMode,
  reopensReadOnly,
  reopensReadWrite,
  runMovedWindow,
  saveChosenReadOnly
} from '../src/renderer/src/databaseOpening'
import { initialState } from '../src/renderer/src/state/storage'
import type { QueryTab } from '../src/renderer/src/state/model'
import { databaseSwitches } from '../src/renderer/src/switches'
import { stubStorage } from './helpers/storage'
import { heldSwitch, settle } from './helpers/switches'

let ids = 0
beforeEach(() => {
  stubStorage()
  vi.stubGlobal('crypto', { randomUUID: () => `id${++ids}` })
  vi.stubGlobal('window', { queryWorkshop: { platform: 'win32' } })
})
afterEach(() => void vi.unstubAllGlobals())

const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })

describe('what is said when a database file is opened', () => {
  const path = 'C:\\data\\sales.duckdb'
  const result = (changes: Partial<AttachResult> = {}): AttachResult => ({
    name: 'sales',
    path,
    readOnly: false,
    alreadyAttached: false,
    ...changes
  })

  it('says it was opened when the query window went into it', () => {
    expect(attachNotice(path, result(), { name: 'sales' })).toEqual({ text: 'Opened "sales".', error: false })
    expect(attachNotice(path, result({ readOnly: true }), null)).toEqual({
      text: 'Opened "sales" read-only.',
      error: false
    })
    expect(attachNotice(path, result({ alreadyAttached: true, readOnly: true }), { name: 'sales' })).toEqual({
      text: '"sales" is already open (read-only).',
      error: false
    })
  })

  it('says the file is open, not that it could not be opened, when only the query window stayed where it was', () => {
    const error = 'TransactionContext Error: Current transaction is aborted (please ROLLBACK)\nmore detail'
    const notice = attachNotice(path, result(), { error })
    expect(notice.text).toBe(
      'Opened "sales", but this query window stays in its current database: ' +
        'TransactionContext Error: Current transaction is aborted (please ROLLBACK)'
    )
    expect(notice.text).not.toMatch(/Could not open/)
    expect(notice.detail).toBe(`${path}\n${error}`)
    expect(notice.error).toBe(true)
  })

  it('says the same of a file that was open already', () => {
    const notice = attachNotice(path, result({ alreadyAttached: true }), { error: 'No.' })
    expect(notice.text).toBe('"sales" is already open, but this query window stays in its current database: No.')
  })
})

describe('a database file that finishes opening', () => {
  const idle = { chosenSince: false, waiting: false }

  /** What the page asks once the file is open, as it asks it. */
  const decide = (switches: ReturnType<typeof databaseSwitches>, mark: number, current: QueryTab, waiting = false): boolean =>
    movesToOpened(current, { chosenSince: switches.chosenSince('q', mark), waiting })

  it('puts the query window it was opened from in it when nothing has changed there meanwhile', () => {
    expect(movesToOpened(tab(), idle)).toBe(true)
  })

  it('leaves the window where the user put it after asking for the file, and a run waiting on it runs there', async () => {
    // The window is in memory; a large file is asked for, and while it opens the user picks sales
    // and presses F5. The engine answers the file first, as it does its work on databases in turn.
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const waited = switches.settled('q')
    // Moved, the window would have a switch to the file's database after the one to sales, and
    // the run would wait for it too and run there.
    expect(decide(switches, mark, tab(), true)).toBe(false)
    sales.answer({ name: 'sales' })
    await expect(waited).resolves.toEqual({ failed: false, name: 'sales' })
    // Nor once the switch to sales is over and nothing waits: sales was chosen last.
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(false)
  })

  it('moves a window whose switch was under way when the file was asked for, once that switch is over', async () => {
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const mark = switches.mark('q')
    sales.answer({ name: 'sales' })
    await settle()
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(true)
  })

  it('moves a window whose switches chosen before the file are still to be answered, after them', async () => {
    // sales is sent, and hr is held in the page until sales is answered; then the file is asked for.
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    const hr = heldSwitch()
    const sent: string[] = []
    void switches.begin('q', 'sales', () => (sent.push('sales'), sales.send()))
    void switches.begin('q', 'hr', () => (sent.push('hr'), hr.send()))
    const mark = switches.mark('q')
    // The engine answers sales, then the file, before hr has been answered.
    sales.answer({ name: 'sales' })
    await settle()
    expect(switches.pending('q')).toBe(true)
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(true)
    // The move to the file's database goes after hr, so the window ends in the file asked for last.
    const order: string[] = []
    const move = switches.begin('q', 'big', async () => (order.push('big'), { name: 'big' }))
    void switches.settled('q').then(() => order.push('settled'))
    expect(sent).toEqual(['sales', 'hr'])
    hr.answer({ name: 'hr' })
    await expect(move).resolves.toEqual({ name: 'big' })
    await settle()
    expect(order).toEqual(['big', 'settled'])
  })

  it('moves a window whose switch chosen before the file failed, which left it where it was', async () => {
    const switches = databaseSwitches(() => undefined)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    const mark = switches.mark('q')
    sales.answer({ error: 'Catalog Error: no such database' })
    await settle()
    expect(decide(switches, mark, tab())).toBe(true)
  })

  it('does not move a window that is gone, busy or has a run waiting', () => {
    expect(movesToOpened(undefined, idle)).toBe(false)
    expect(movesToOpened(tab({ status: 'running' }), idle)).toBe(false)
    expect(movesToOpened(tab({ exporting: 'run' }), idle)).toBe(false)
    expect(movesToOpened(tab(), { ...idle, waiting: true })).toBe(false)
  })

  it('does not move a window that a USE run in it has put in another database', () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    // The run ends in sales, as the page is told before the window shows it.
    expect(runMovedWindow(tab(), 'sales')).toBe(true)
    switches.mark('q')
    expect(decide(switches, mark, tab({ database: 'sales' }))).toBe(false)
    // A run that leaves the window where it was is no choice of its database, whatever the case of its name.
    expect(runMovedWindow(tab({ database: 'Sales' }), 'sales')).toBe(false)
    expect(runMovedWindow(undefined, 'sales')).toBe(false)
  })
})

describe('a database file the app is given to open', () => {
  it('opens read-write, and only File > Open Recent opens one read-only again', () => {
    expect(recentAttachMode(true, true)).toBe('open')
    expect(recentAttachMode(true, false)).toBe('open')
    expect(recentAttachMode(false, true)).toBe('readOnly')
    expect(recentAttachMode(false, false)).toBe('open')
  })
})

describe('a database file the app is launched with', () => {
  const path = 'C:\\data\\sales.duckdb'
  const result = (changes: Partial<AttachResult> = {}): AttachResult => ({
    name: 'sales',
    path,
    readOnly: true,
    alreadyAttached: true,
    ...changes
  })

  it('is reopened read-write when the databases open last time had it open read-only', () => {
    expect(reopensReadWrite(true, 'open', result(), [])).toBe(true)
  })

  it('is not reopened when it is open read-write already, or was not open before', () => {
    expect(reopensReadWrite(true, 'open', result({ readOnly: false }), [])).toBe(false)
    expect(reopensReadWrite(true, 'open', result({ alreadyAttached: false }), [])).toBe(false)
  })

  it('is the only one reopened: File > Open Recent and Open Database leave the mode as it is', () => {
    expect(reopensReadWrite(false, 'open', result(), [])).toBe(false)
    expect(reopensReadWrite(false, 'readOnly', result(), [])).toBe(false)
  })

  it('is not reopened when the user opened it read-only, or made it so, in this session', () => {
    // By its path, as Windows spells a file name whatever its case.
    expect(reopensReadWrite(true, 'open', result(), ['c:\\DATA\\Sales.duckdb'])).toBe(false)
    expect(reopensReadWrite(true, 'open', result(), ['C:\\data\\other.duckdb'])).toBe(true)
  })

  it('is not reopened when the user asked for it read-only and found it open so already', () => {
    // The last session left it read-only, and Open Database Read-Only (or Open Recent) found it so.
    expect(readOnlyChoice('readOnly', result())).toBe(true)
    // Opened for the first time, it is as the user asked for it.
    expect(readOnlyChoice('readOnly', result({ alreadyAttached: false }))).toBe(true)
    expect(readOnlyChoice('open', result({ alreadyAttached: false, readOnly: false }))).toBe(false)
    // Found open as it was, with nothing asked of its mode, it says nothing of the user's choice.
    expect(readOnlyChoice('open', result())).toBeNull()
    expect(readOnlyChoice('readOnly', result({ readOnly: false }))).toBeNull()
  })

  it('keeps the files opened read-only over a reload of the page, as the engine keeps them open', () => {
    const session = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => void session.set(key, value)
    })
    expect(loadChosenReadOnly()).toEqual([])
    saveChosenReadOnly([path])
    expect(loadChosenReadOnly()).toEqual([path])
    expect(reopensReadWrite(true, 'open', result(), loadChosenReadOnly())).toBe(false)
    // Without anywhere to keep them, the page has none from before.
    vi.stubGlobal('sessionStorage', undefined)
    expect(loadChosenReadOnly()).toEqual([])
    expect(() => saveChosenReadOnly([path])).not.toThrow()
  })

  it('is reopened read-only when that is asked for and it is open read-write, and says so', () => {
    const open = result({ readOnly: false })
    expect(reopensReadOnly('readOnly', open)).toBe(true)
    expect(reopensReadOnly('open', open)).toBe(false)
    expect(reopensReadOnly('readOnly', result())).toBe(false)
    expect(reopensReadOnly('readOnly', result({ readOnly: false, alreadyAttached: false }))).toBe(false)
    expect(attachNotice(path, result(), { name: 'sales' }, { reopened: true }).text).toBe('"sales" was open read-write, and is now open read-only.')
    expect(attachNotice(path, open, { name: 'sales' }, { error: 'A query is running.' })).toMatchObject({
      text: '"sales" is already open (read-write), and could not be reopened read-only: A query is running.',
      error: true
    })
  })

  it('says that it was reopened read-write', () => {
    const now = result({ readOnly: false })
    expect(attachNotice(path, now, { name: 'sales' }, { reopened: true })).toEqual({
      text: '"sales" was open read-only, and is now open read-write.',
      error: false
    })
  })

  it('says, as a problem, that it could not be reopened read-write, and why', () => {
    const error = 'IO Error: Could not set lock on file\nConflicting lock is held'
    expect(attachNotice(path, result(), { name: 'sales' }, { error })).toEqual({
      text: '"sales" is already open (read-only), and could not be reopened read-write: Could not set lock on file',
      detail: `${path}\n${error}`,
      error: true
    })
    // The window that could not be moved is in the detail too.
    const notice = attachNotice(path, result(), { error: 'No.' }, { error })
    expect(notice.detail).toBe(`${path}\n${error}\nNo.`)
  })
})
