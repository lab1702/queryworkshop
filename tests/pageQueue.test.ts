// What the menu and the system send the page, also while there is no page, or no window, to take it.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createPageQueue } from '../src/main/pageQueue'
import type { PageQueue } from '../src/main/pageQueue'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-queue-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const note = join(dir, 'recent-cleared')
/** What the page got, in order. */
let sent: [string, string][]
let hasWindow: boolean
let mayMake: boolean
let made: number
/** What was done to the menu, in order. */
let menu: string[]

const newQueue = (): PageQueue =>
  createPageQueue({
    page: () => (hasWindow ? { send: (channel, value) => void sent.push([channel, value]) } : null),
    mayMakeWindow: () => mayMake,
    makeWindow: () => {
      made++
      hasWindow = true
    },
    clearRecentMenu: () => void menu.push('recent cleared'),
    rebuildMenu: () => void menu.push('built'),
    recentClearedPath: () => note
  })

let queue: PageQueue
beforeEach(() => {
  rmSync(note, { force: true })
  sent = []
  hasWindow = true
  mayMake = true
  made = 0
  menu = []
  queue = newQueue()
})

describe('a message to the page', () => {
  it('waits for a page that is there to take it, and keeps its place', () => {
    queue.send('app:openLaunched', 'a.duckdb')
    queue.send('app:command', 'closeQuery')
    expect(sent).toEqual([])
    queue.pageIsListening()
    queue.send('app:openRecent', 'b.sql')
    const all = [['app:openLaunched', 'a.duckdb'], ['app:command', 'closeQuery'], ['app:openRecent', 'b.sql']]
    expect(sent).toEqual(all)

    // The page is loaded again, and says it is there once more: each message comes once.
    queue.pageIsGone()
    queue.send('app:command', 'newQuery')
    expect(sent).toEqual(all)
    queue.pageIsListening()
    expect(sent).toEqual([...all, ['app:command', 'newQuery']])
  })

  it('makes a window where there is none, for what opens something', () => {
    hasWindow = false
    queue.send('app:command', 'openFile')
    expect(made).toBe(1)
    queue.pageIsListening()
    expect(sent).toEqual([['app:command', 'openFile']])
  })

  it('makes no window before the app is ready, or once it is quitting', () => {
    hasWindow = false
    mayMake = false
    queue.send('app:openLaunched', 'a.sql')
    expect(made).toBe(0)
    // The window that comes gets it.
    hasWindow = true
    queue.pageIsListening()
    expect(sent).toEqual([['app:openLaunched', 'a.sql']])
  })

  it('for a window that is closed is not for the next one', () => {
    queue.send('app:openRecent', 'a.sql')
    queue.windowClosed()
    queue.pageIsListening()
    expect(sent).toEqual([])
  })
})

describe('a menu command with no window, as on macOS once it is closed', () => {
  beforeEach(() => void (hasWindow = false))

  it('that has nothing to act on is dropped, and the menu is as it was: a ticked item has ticked itself', () => {
    for (const command of ['toggleActualPlan', 'toggleTabFocus', 'closeQuery', 'find']) queue.send('app:command', command)
    expect(made).toBe(0)
    expect(menu).toEqual(['built', 'built', 'built', 'built'])
    hasWindow = true
    queue.pageIsListening()
    expect(sent).toEqual([])
  })

  it('that clears the recent list shows it cleared now, and has the next page clear it once', () => {
    queue.send('app:command', 'clearRecent')
    queue.send('app:command', 'clearRecent')
    expect(menu.slice(0, 2)).toEqual(['recent cleared', 'built'])
    expect(made).toBe(0)
    expect(existsSync(note)).toBe(true)
    // A window that is closed before its page listened does not take it with it.
    queue.windowClosed()
    hasWindow = true
    queue.pageIsListening()
    expect(sent).toEqual([['app:command', 'clearRecent']])
    // Delivered, it is forgotten.
    expect(existsSync(note)).toBe(false)
  })

  it('that clears the recent list does so in a later run too, ahead of the files that run is given', () => {
    queue.send('app:command', 'clearRecent')
    // The app ends, and is started again with a file, which is to be on the cleared list.
    queue = newQueue()
    queue.send('app:openLaunched', 'a.sql')
    queue.starting()
    queue.pageIsListening()
    expect(sent).toEqual([['app:command', 'clearRecent'], ['app:openLaunched', 'a.sql']])
    expect(existsSync(note)).toBe(false)
  })
})

it('clears nothing at a start with nothing noted', () => {
  queue.starting()
  queue.pageIsListening()
  expect(sent).toEqual([])
  writeFileSync(note, '')
  queue = newQueue()
  queue.starting()
  queue.pageIsListening()
  expect(sent).toEqual([['app:command', 'clearRecent']])
})
