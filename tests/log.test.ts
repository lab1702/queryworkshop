// The log of what the app's processes did: how it is kept, and what must never be in it.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOG_NAME, OLD_LOG_NAME, openLog } from '../src/main/log'
import { homeHider, lineCleaner, loggedError } from '../src/main/logText'

/** While `stuck` is set, adding to a file waits for it, as on a drive that has stopped answering. */
const drive = vi.hoisted(() => ({ stuck: null as Promise<void> | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const appendFile: typeof actual.appendFile = async (...args) => {
    await drive.stuck
    return actual.appendFile(...args)
  }
  return { ...actual, appendFile, default: { ...actual, appendFile } }
})

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-log-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let folders = 0
let folder: string
beforeEach(() => {
  drive.stuck = null
  folder = join(dir, String(++folders), 'logs')
})
const read = (name = LOG_NAME): string => readFileSync(join(folder, name), 'utf8')
const now = (): Date => new Date('2026-01-02T03:04:05.678Z')

describe('the log', () => {
  it('makes its folder with the first line, and has each entry with its time', async () => {
    const log = openLog(folder, undefined, now)
    expect(existsSync(folder)).toBe(false)
    log.write('one')
    log.write('two\r\nand more\n')
    await log.flushed()
    expect(read()).toBe('2026-01-02T03:04:05.678Z one\n2026-01-02T03:04:05.678Z two\n  and more\n')
    // The next run of the app goes on in the same file.
    const next = openLog(folder, undefined, now)
    next.write('three')
    await next.flushed()
    expect(read().split('\n')).toHaveLength(5)
  })

  it('never has more than two files, neither past its size, with the newest lines in them', async () => {
    const log = openLog(folder, 1000, now)
    for (let line = 0; line < 200; line++) {
      log.write(`line ${line}`)
      if (line % 7 === 0) await log.flushed()
    }
    await log.flushed()
    expect(readdirSync(folder).sort()).toEqual([LOG_NAME, OLD_LOG_NAME].sort())
    for (const name of [LOG_NAME, OLD_LOG_NAME]) expect(statSync(join(folder, name)).size).toBeLessThanOrEqual(1000)
    const lines = (read(OLD_LOG_NAME) + read()).trimEnd().split('\n').map((line) => Number(line.split(' ').at(-1)))
    expect(lines.at(-1)).toBe(199)
    expect(lines).toEqual(Array.from(lines, (_, index) => lines[0] + index))
  })

  it('starts over where the old file cannot be replaced, rather than growing without end', async () => {
    mkdirSync(join(folder, OLD_LOG_NAME, 'in-the-way'), { recursive: true })
    const log = openLog(folder, 200, now)
    for (let line = 0; line < 30; line++) {
      log.write(`line ${line}`)
      await log.flushed()
    }
    expect(statSync(join(folder, LOG_NAME)).size).toBeLessThanOrEqual(200)
    expect(read()).toContain('line 29')
  })

  it('does not fail where it cannot be written, and goes on once it can', async () => {
    mkdirSync(join(folder, '..'), { recursive: true })
    writeFileSync(folder, 'a file where the folder should be')
    const log = openLog(folder, undefined, now)
    log.write('lost')
    log.writeNow('lost too')
    await log.flushed()
    rmSync(folder)
    log.write('kept')
    await log.flushed()
    expect(read()).toBe('2026-01-02T03:04:05.678Z kept\n')
  })

  it('holds up neither the app nor its end on a drive that does not answer, and does not fill the memory', async () => {
    let answer = (): void => undefined
    drive.stuck = new Promise((resolve) => (answer = resolve))
    const log = openLog(folder, undefined, now)
    const started = Date.now()
    for (let line = 0; line < 5000; line++) log.write(`line ${line}`)
    log.writeNow('the last')
    await log.flushed(50)
    expect(Date.now() - started).toBeLessThan(2000)
    answer()
    await log.flushed(5000)
    const lines = read().trimEnd().split('\n')
    expect(lines.length).toBeLessThan(200)
    expect(lines.at(-1)).toMatch(/the last$/)
  })

  it('leaves out the oldest of the entries that wait, as the newest say how it ended, and says where and how many', async () => {
    let answer = (): void => undefined
    drive.stuck = new Promise((resolve) => (answer = resolve))
    const log = openLog(folder, undefined, now)
    for (let line = 0; line < 5000; line++) log.write(`line ${line}`)
    answer()
    await log.flushed(5000)
    const lines = read()
      .trimEnd()
      .split('\n')
      .map((line) => line.slice('2026-01-02T03:04:05.678Z '.length))
    // The first is written at once: the drive is waited for only after it is taken.
    expect(lines.slice(0, 3)).toEqual(['line 0', '4899 entries were left out here: the log could not keep up.', 'line 4900'])
    expect(lines.at(-1)).toBe('line 4999')
    expect(lines).toHaveLength(102)
  })

  it('does not leave out an entry that was to be on disk at once', async () => {
    let answer = (): void => undefined
    drive.stuck = new Promise((resolve) => (answer = resolve))
    const log = openLog(folder, undefined, now)
    log.write('first')
    log.writeNow('Quitting.')
    for (let line = 0; line < 500; line++) log.write(`line ${line}`)
    answer()
    await log.flushed(5000)
    expect(read()).toContain('Quitting.')
    expect(read()).toContain('line 499')
  })

  it('has an entry on disk at once when the app may be about to end, after those that waited', () => {
    const log = openLog(folder, undefined, now)
    log.writeNow('at once')
    expect(read()).toBe('2026-01-02T03:04:05.678Z at once\n')
  })

  it('cuts an entry without end short', async () => {
    const log = openLog(folder, undefined, now)
    log.write('x'.repeat(1_000_000))
    await log.flushed()
    expect(read().length).toBeLessThan(5000)
  })
})

/** What of a text the log would have, line by line, as the engine's process prints it. */
const cleaned = (text: string, home = '/home/me'): string => {
  const clean = lineCleaner(home, () => 0)
  return text
    .split('\n')
    .map(clean)
    .filter((line) => line !== null)
    .join('\n')
}

describe('what of an error the log has', () => {
  it('is its kind and where it was made, and none of the SQL, values and names DuckDB quotes', async () => {
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    await connection.run("create table patients_x(id int primary key, note varchar); insert into patients_x values (77031, 'zoster')")
    try {
      for (const sql of [
        'select * from patients_x wher id = 77031',
        'select * from patientz',
        "select 'zoster'::int",
        'insert into patients_x values (77031, null)',
        "select zoster from patients_x where note = 'zoster'",
        "select * from read_csv('/home/me/patients_x.csv')",
        "attach '/nowhere/patients_x.duckdb'",
        "select error('zoster of 77031\n and patients_x')"
      ]) {
        const error: unknown = await connection.run(sql).then(
          () => null,
          (reason: unknown) => reason
        )
        expect(error, sql).toBeInstanceOf(Error)
        const text = `Engine request failed: ${(error as Error).stack}`
        // What is looked for is there to be found.
        expect(text, sql).toMatch(/patient|zoster|77031/i)
        const kept = cleaned(text)
        expect(kept, sql).not.toMatch(/patient|zoster|77031|\bwher\b|LINE/i)
        expect(kept, sql).toMatch(/^Engine request failed: Error: [\w ]+ Error: …$/m)
      }
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
  })

  it('is not the name of a database or a file, in quotes or out of them', () => {
    expect(cleaned('Could not write "my sales" out of its .wal file: Error: IO Error: disk full')).toBe(
      'Could not write … out of its .wal file: Error: IO Error: …'
    )
    expect(cleaned("Error: ENOENT: no such file or directory, open 'C:\\Data\\it's mine.sql'")).toBe(
      'Error: ENOENT: no such file or directory, open …'
    )
    expect(cleaned('Error: cannot read C:\\My Data\\a b.csv')).toBe('Error: cannot read …')
    expect(cleaned('Error: cannot read /data/a b.csv')).toBe('Error: cannot read …')
    expect(cleaned('lost shop.duckdb here')).toBe('lost … here')
    // One that has no end on its line is taken to go on.
    expect(cleaned("Error: near 'select secret")).toBe('Error: near …')
  })

  it('leaves alone what says what happened', () => {
    for (const line of [
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
      "TypeError: Cannot read properties of undefined",
      '[1234:0101/120000.123:ERROR:node_service.cc(123)] Exiting',
      ' 1: 00007FF6C0A4D8BF node::SetCppgcReference+15599'
    ]) {
      expect(cleaned(line)).toBe(line)
    }
    expect(cleaned('Error: INTERNAL Error: Attempted to access index 4 within vector "x" of size 4')).toBe(
      'Error: INTERNAL Error: Attempted to access index 4 within vector … of size 4'
    )
  })

  it('goes on after an error that came without a stack', () => {
    let time = 0
    const clean = lineCleaner('/home/me', () => time)
    expect(clean('Error: Parser Error: syntax error at or near "wher"')).toBe('Error: Parser Error: …')
    expect(clean('LINE 1: select secret')).toBeNull()
    time += 5000
    expect(clean('Something else')).toBe('Something else')
  })

  it('takes no time over a line without end', () => {
    const clean = lineCleaner('/home/me')
    const started = Date.now()
    for (const text of ['x', "'", "a'", 'A b ', '/', 'C:\\', 'x.']) clean(text.repeat(100_000))
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('has the stack of an error of the main process, and nothing of what is thrown that is no error', () => {
    const text = loggedError(new Error('Could not open "shop"\nwith secret'), '/home/me')
    expect(text).toMatch(/^Error: Could not open …\n\s+at .*log\.test\.ts/)
    expect(text).not.toContain('secret')
    expect(loggedError('select secret', '/home/me')).toBe('string thrown')
  })
})

describe('the home folder', () => {
  it('is hidden, whichever way its path is written', () => {
    const hide = homeHider('C:\\Users\\Åsa Berg')
    expect(hide('at f (C:\\Users\\Åsa Berg\\app\\index.js:1:2)')).toBe('at f (~\\app\\index.js:1:2)')
    expect(hide('at f (file:///c:/users/Åsa Berg/app/index.js:1:2)')).toBe('at f (file:///~/app/index.js:1:2)')
    // By the short name Windows has for it, and as part of an address.
    expect(hide('C:\\Users\\SABERG~1\\x')).toBe('~\\x')
    expect(hide('file:///C:/Users/%C3%85sa%20Berg/x')).toBe('file:///~/x')
    expect(hide('C:\\Program Files\\x')).toBe('C:\\Program Files\\x')
  })

  it('is hidden on Linux and macOS, and not a folder that only starts like it', () => {
    expect(homeHider('/home/me')('/home/me/a.js /home/me')).toBe('~/a.js ~')
    expect(homeHider('/Users/me')('/Users/me/a.js')).toBe('~/a.js')
    expect(homeHider('/srv/me')('/srv/me/a.js /srv/meadow/b.js')).toBe('~/a.js /srv/meadow/b.js')
    // A home at the top, as of a user a container runs as, is in every path and says nothing.
    expect(homeHider('/')('/usr/lib/x.js')).toBe('/usr/lib/x.js')
  })
})
