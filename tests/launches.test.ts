// Starting the app while it runs, or while it is quitting, and the files it is given to open.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLaunches } from '../src/main/launches'
import type { Launches } from '../src/main/launches'
import { relaunchArgs, requestedPaths } from '../src/main/paths'
import { createRelaunch } from '../src/main/relaunch'
import { FakeWindow } from './mainFakes'

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-launches-')))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const file = (name: string): string => join(dir, name)
/** A folder of its own to start the app from. */
const folder = (): string => mkdtempSync(join(dir, 'cwd-'))
for (const name of ['a.sql', 'b.sql', 'shop.duckdb', 'app.log', 'app.exe']) writeFileSync(file(name), '')

let leaving: boolean
let ready: boolean
let window: FakeWindow | null
let made: number
let opened: string[]
let later: string[][]
let launches: Launches

beforeEach(() => {
  leaving = false
  ready = true
  window = new FakeWindow()
  made = 0
  opened = []
  later = []
  launches = createLaunches({
    leaving: () => leaving,
    relaunchLater: (paths) => void later.push([...paths]),
    window: () => window,
    isReady: () => ready,
    makeWindow: () => void made++,
    send: (path) => void opened.push(path),
    own: [file('app.exe')],
    quietMs: 20
  })
})

describe('starting the app a second time', () => {
  it('brings its window to the front and opens the files there, the databases first', async () => {
    window!.minimized = true
    launches.secondInstance(['--flag', 'a.sql', 'shop.duckdb', 'missing.sql'], dir)
    expect(window!.done).toEqual(['restore', 'focus'])
    await vi.waitFor(() => expect(opened).toEqual([file('shop.duckdb'), file('a.sql'), file('missing.sql')]))
    expect(made).toBe(0)
  })

  it('makes a window where there is none, but not before the app is ready', () => {
    window = null
    ready = false
    launches.secondInstance([], dir)
    expect(made).toBe(0)
    ready = true
    launches.secondInstance([], dir)
    expect(made).toBe(1)
  })
})

it('files of other kinds are handed to the page as well, which says that they are not opened, but not the app itself', async () => {
  launches.secondInstance(['--flag', file('app.exe'), dir, 'app.log', 'a.sql'], dir)
  await vi.waitFor(() => expect(opened).toEqual([file('app.log'), file('a.sql')]))
})

describe('starting the app while it is quitting', () => {
  beforeEach(() => void (leaving = true))

  it('has it started again with those files, rather than dropping them or using a window that goes away', async () => {
    launches.secondInstance(['--flag', 'a.sql'], dir)
    launches.openFile(file('b.sql'))
    // On macOS, where the window is only hidden meanwhile.
    launches.activate()
    expect(later).toEqual([[resolve(dir, 'a.sql')], [file('b.sql')], []])
    await new Promise((done) => setTimeout(done, 60))
    expect(opened).toEqual([])
    expect(window!.done).toEqual([])
    expect(made).toBe(0)
  })

  it('does so too for files that were given a moment before', async () => {
    leaving = false
    launches.openFile(file('a.sql'))
    leaving = true
    await vi.waitFor(() => expect(later).toEqual([[file('a.sql')]]))
    expect(opened).toEqual([])
  })

  it('passes on the files that were asked for, as full paths, and no switches', () => {
    const cwd = folder()
    expect(requestedPaths(['--allow-file-access-from-files', 'a.sql', '', join(cwd, 'b.duckdb'), 'file:///tmp/c.sql'], cwd)).toEqual([
      resolve(cwd, 'a.sql'),
      join(cwd, 'b.duckdb'),
      'file:///tmp/c.sql'
    ])
  })

  it('starts the new instance with its own switches and, in development, the app folder first', () => {
    const own = ['--inspect=9229', '/home/me/open-at-start.sql', '--', '--lang=de']
    expect(relaunchArgs(own, null, ['/a.sql'])).toEqual(['--inspect=9229', '--lang=de', '/a.sql'])
    expect(relaunchArgs(own, '/dev/queryworkshop', ['/a.sql', '/b.duckdb'])).toEqual([
      '--inspect=9229',
      '--lang=de',
      '/dev/queryworkshop',
      '/a.sql',
      '/b.duckdb'
    ])
  })
})

describe('files macOS gives the app to open', () => {
  it('are taken as one list, in which the databases come first', async () => {
    for (const name of ['a.sql', 'shop.duckdb', 'b.sql']) launches.openFile(file(name))
    await vi.waitFor(() => expect(opened).toEqual([file('shop.duckdb'), file('a.sql'), file('b.sql')]))
  })

  it('come with a window when the app has none and is started again', () => {
    launches.activate()
    expect(made).toBe(0)
    window = null
    launches.activate()
    expect(made).toBe(1)
  })
})

describe('the instance that is started once this one has ended', () => {
  const make = (appImage?: string): { relaunched: unknown[]; relaunch: ReturnType<typeof createRelaunch> } => {
    const relaunched: unknown[] = []
    const relaunch = createRelaunch({
      ownArgs: ['--lang=de', '/open-at-start.sql'],
      appPath: '/dev/queryworkshop',
      appImage,
      relaunch: (options) => void relaunched.push(options)
    })
    return { relaunched, relaunch }
  }

  it('is one, given every file asked for once, and only as this one ends', () => {
    const { relaunched, relaunch } = make()
    relaunch.later(['/a.sql'])
    relaunch.later([])
    relaunch.later(['/b.duckdb', '/a.sql'])
    expect(relaunched).toEqual([])
    relaunch.ending()
    expect(relaunched).toEqual([{ args: ['--lang=de', '/dev/queryworkshop', '/a.sql', '/b.duckdb'] }])
  })

  it('is started for what is asked for at the very last moment as well', () => {
    const { relaunched, relaunch } = make()
    relaunch.ending()
    expect(relaunched).toEqual([])
    relaunch.later(['/a.sql'])
    expect(relaunched).toEqual([{ args: ['--lang=de', '/dev/queryworkshop', '/a.sql'] }])
  })

  it('is started from the AppImage itself, whose folder goes away with this one', () => {
    const { relaunched, relaunch } = make('/home/me/QueryWorkshop.AppImage')
    relaunch.later([])
    relaunch.ending()
    expect(relaunched).toEqual([{ args: ['--lang=de', '/dev/queryworkshop'], execPath: '/home/me/QueryWorkshop.AppImage' }])
  })
})
