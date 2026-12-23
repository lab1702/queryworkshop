// The engine's process as the main process keeps it, and what is noted of it in the log.
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { engineEnv, engineForkOptions } from '../src/main/engineEnv'
import { createEngineHost, exitReason, PRINTED_DRAIN_MS } from '../src/main/engineHost'
import type { EngineHost, EngineHostParts } from '../src/main/engineHost'
import { EXIT_GRACE_MS, SHUTDOWN_TIMEOUT_MS } from '../src/main/engineStop'
import { ENGINE_INVALIDATED, ENGINE_LOG_MARK_VARIABLE, ENGINE_SHUTDOWN, ENGINE_SHUTDOWN_DONE, ENGINE_SHUTDOWN_PROGRESS, RESULT_MEMORY_VARIABLE } from '../src/shared/protocol'

class FakeProcess extends EventEmitter {
  static next = 1
  readonly pid = FakeProcess.next++
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly posted: { type?: unknown }[] = []
  killed = 0
  immortal = false
  postMessage(message: unknown): void {
    this.posted.push(message as { type?: unknown })
  }
  kill(): boolean {
    this.killed++
    if (!this.immortal) this.end(1)
    return !this.immortal
  }
  /** Ends as a process does: its exit is told before the last of what it printed has been read. */
  end(code: number): void {
    this.emit('exit', code)
    this.stdout.emit('end')
    this.stderr.emit('end')
  }
}

let started: FakeProcess[]
let removed: FakeProcess[]
let ended: string[]
let logged: string[]
let printed: string[]
/** The mark each engine was started with, and the one its lines were read by. */
let marks: { forked: string; read?: string }[]
let host: EngineHost<FakeProcess>

/** The parts of a host as the tests give them: its engines are FakeProcess, and what it does goes into the lists above. */
function hostParts(): EngineHostParts<FakeProcess> {
  return {
    fork: (logMark) => {
      marks.push({ forked: logMark })
      const child = new FakeProcess()
      started.push(child)
      return child
    },
    removeParts: async (owner) => void removed.push(owner),
    ended: (why, cause) => void ended.push(cause ? `${cause}: ${why}` : why),
    log: (text) => void logged.push(text),
    cleaner: (logMark) => {
      marks.at(-1)!.read = logMark
      return (line) => (line.includes('secret') ? null : line)
    },
    print: (to, chunk) => void printed.push(`${to}: ${chunk.toString()}`),
    // Where an exit code is a number and no more, whatever system the tests run on: how one is read elsewhere is
    // told under 'how a process ended'.
    platform: 'win32'
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  started = []
  removed = []
  ended = []
  logged = []
  printed = []
  marks = []
  host = createEngineHost(hostParts())
})
afterEach(() => void vi.useRealTimers())

describe('an engine that ends by itself', () => {
  it('is told of with how it ended, has its files removed, and is started again when it is needed', async () => {
    const first = host.ensure()
    expect(host.ensure()).toBe(first)
    first.end(7)
    expect(ended).toEqual(['exit code 7'])
    expect(removed).toEqual([first])
    expect(host.current()).toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(logged).toEqual(['Engine ended by itself, exit code 7.'])
    expect(host.ensure()).not.toBe(first)
  })

  it('does not take the one that was started after it along', async () => {
    const old = host.ensure()
    old.immortal = true
    void host.stop()
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS + EXIT_GRACE_MS)
    const next = host.ensure()
    // The old one ends after all, long after it was given up on.
    old.end(0)
    expect(host.current()).toBe(next)
    expect(removed).toEqual([old, old])
    expect(ended).toEqual([])
  })
})

describe('an engine that is asked to stop', () => {
  it('ends without the page being told, and connections wait for it to be gone', async () => {
    const child = host.ensure()
    const stopped = host.stop()
    expect(host.stopping()).toBe(true)
    expect(child.posted).toEqual([{ type: ENGINE_SHUTDOWN }])
    // Asked twice, it is one stop.
    expect(host.stop()).toBe(stopped)
    const act = vi.fn()
    host.whenReady(act)
    child.emit('message', { type: ENGINE_SHUTDOWN_DONE })
    expect(act).not.toHaveBeenCalled()
    child.end(0)
    await stopped
    expect(act).toHaveBeenCalledTimes(1)
    expect(host.stopping()).toBe(false)
    expect(host.current()).toBeNull()
    expect(ended).toEqual([])
    expect(logged).toEqual(['Engine ended as asked, exit code 0.'])
    // With nothing being stopped, there is nothing to wait for.
    host.whenReady(act)
    expect(act).toHaveBeenCalledTimes(2)
  })

  it('is given up on when it cannot even be killed, and its files are removed', async () => {
    const child = host.ensure()
    child.immortal = true
    const stopped = host.stop()
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS + EXIT_GRACE_MS)
    await stopped
    expect(child.killed).toBe(1)
    expect(host.current()).toBeNull()
    expect(removed).toEqual([child])
    expect(logged).toEqual(['Engine given up on: it did not end.'])
  })

  it('gets no more time for being at work once it is hurried', async () => {
    const child = host.ensure()
    void host.stop()
    host.hurry()
    for (let ms = 0; ms < SHUTDOWN_TIMEOUT_MS; ms += 1000) {
      child.emit('message', { type: ENGINE_SHUTDOWN_PROGRESS })
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(child.killed).toBe(1)
  })

  it('waits for the line that says how the one before ended, when that one crashed just before', async () => {
    host.ensure().emit('exit', 5)
    // Quitting writes the log out once this resolves.
    const stopped = host.stop()
    let done = false
    void stopped.then(() => (done = true))
    await vi.advanceTimersByTimeAsync(PRINTED_DRAIN_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(logged).toEqual(['Engine ended by itself, exit code 5.'])
  })

  it('also waits for it when a new one was started since', async () => {
    host.ensure().emit('exit', 5)
    const next = host.ensure()
    const stopped = host.stop()
    next.end(0)
    let done = false
    void stopped.then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(logged).toEqual(['Engine ended as asked, exit code 0.'])
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(PRINTED_DRAIN_MS)
    expect(done).toBe(true)
    expect(logged).toEqual(['Engine ended as asked, exit code 0.', 'Engine ended by itself, exit code 5.'])
  })

  it('is nothing when none is running', async () => {
    await host.stop()
    host.hurry()
    expect(started).toEqual([])
  })
})

describe('an engine that is ended at once', () => {
  it('is killed without being asked to close anything, and the page is told why it ended', async () => {
    const child = host.ensure()
    host.end('asked')
    expect(child.posted).toEqual([])
    expect(child.killed).toBe(1)
    expect(ended).toEqual(['asked: exit code 1'])
    expect(removed).toEqual([child])
    expect(host.ensure()).not.toBe(child)
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(logged).toEqual(['Engine ended as asked, exit code 1.'])
    expect(ended).toHaveLength(1)
  })

  it('is so when it says that DuckDB cannot go on, once', async () => {
    const child = host.ensure()
    child.immortal = true
    child.emit('message', { type: ENGINE_INVALIDATED })
    child.emit('message', { type: ENGINE_INVALIDATED })
    expect(child.killed).toBe(1)
    child.end(1)
    expect(ended).toEqual(['invalidated: exit code 1'])
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(logged).toEqual(['Engine ended as DuckDB could not go on, exit code 1.'])
  })

  it('is given up on when not even that ends it, and the page is told once', async () => {
    const child = host.ensure()
    child.immortal = true
    host.end('asked')
    expect(ended).toEqual([])
    await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS)
    expect(ended).toEqual(['asked: it did not end'])
    const next = host.ensure()
    expect(next).not.toBe(child)
    child.end(1)
    expect(ended).toHaveLength(1)
    expect(host.current()).toBe(next)
  })

  it('is nothing while the engine is being stopped anyway, or when none is running', () => {
    host.end('asked')
    expect(started).toEqual([])
    const child = host.ensure()
    void host.stop()
    host.end('asked')
    expect(child.killed).toBe(0)
  })
})

describe('what the engine prints', () => {
  it('is read by a mark of its own, which each engine is started with and is new each time', () => {
    const first = host.ensure()
    first.end(1)
    host.ensure()
    expect(marks).toHaveLength(2)
    for (const { forked, read } of marks) {
      expect(read).toBe(forked)
      // Long enough that nothing would have it by chance.
      expect(forked.length).toBeGreaterThanOrEqual(16)
    }
    expect(marks[0].forked).not.toBe(marks[1].forked)
  })

  it('goes to the log in whole lines from its errors, and as it came to where the app was started from', () => {
    const child = host.ensure()
    child.emit('spawn')
    const bytes = Buffer.from('Fehler in Å\r\nthe secret\nlast')
    // In the middle of the two bytes of Å.
    const cut = bytes.indexOf(0xc3) + 1
    child.stderr.emit('data', bytes.subarray(0, cut))
    child.stderr.emit('data', bytes.subarray(cut))
    expect(logged).toEqual([`Engine started, process ${child.pid}.`, 'Engine: Fehler in Å'])
    child.stderr.emit('end')
    expect(logged.at(-1)).toBe('Engine: last')
    expect(printed).toHaveLength(2)
  })

  it('has nothing in the log of its other output, which DuckDB fills with SQL and names when asked to, but has it printed', () => {
    const child = host.ensure()
    child.stdout.emit('data', Buffer.from('QueryLog\tINFO\tselect ssn from patients\n'))
    child.stdout.emit('end')
    expect(logged).toEqual([])
    expect(printed).toEqual(['stdout: QueryLog\tINFO\tselect ssn from patients\n'])
  })

  it('has its last lines in the log before the line that says it ended', async () => {
    const child = host.ensure()
    child.emit('exit', 134)
    child.stderr.emit('data', Buffer.from('INTERNAL Error: the cause\n'))
    child.stderr.emit('end')
    expect(logged).toEqual(['Engine: INTERNAL Error: the cause'])
    child.stdout.emit('end')
    await vi.advanceTimersByTimeAsync(0)
    expect(logged).toEqual(['Engine: INTERNAL Error: the cause', 'Engine ended by itself, exit code 134.'])
  })

  it('does not hold up the line that says it ended for long, where what it printed never ends', async () => {
    host.ensure().emit('exit', 3)
    await vi.advanceTimersByTimeAsync(PRINTED_DRAIN_MS - 1)
    expect(logged).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(logged).toEqual(['Engine ended by itself, exit code 3.'])
  })

  it('has an error of V8 noted by its place alone, and not with the report Node makes of it', () => {
    // The report has the environment and the command line in it. Unheard, the event would be an error of its own.
    host.ensure().emit('error', 'FatalError', 'v8::ToLocalChecked', '{"environmentVariables":{"TOKEN":"x"}}')
    expect(logged).toEqual(['Engine failed: FatalError at v8::ToLocalChecked'])
  })
})

describe('how a process ended', () => {
  it('has the large numbers of Windows in the form they are known by too', () => {
    expect(exitReason(3221225477, 'win32')).toBe('exit code 3221225477 (0xC0000005)')
    expect(exitReason(-1073741819, 'win32')).toBe('exit code 3221225477 (0xC0000005)')
    expect(exitReason(1, 'win32')).toBe('exit code 1')
  })

  // The numbers of the signals are those of the system the test runs on, and SIGKILL and SIGSEGV are the same everywhere.
  it('names the signal elsewhere', () => {
    expect(exitReason(137, 'linux')).toBe('exit code 137 (SIGKILL)')
    expect(exitReason(139, 'darwin')).toBe('exit code 139 (SIGSEGV)')
    expect(exitReason(1, 'linux')).toBe('exit code 1')
  })

  it('is told to the page and in the log as the system the engine ran on reads it', async () => {
    // As when Linux ran out of memory and killed it.
    createEngineHost({ ...hostParts(), platform: 'linux' }).ensure().end(137)
    await vi.advanceTimersByTimeAsync(0)
    expect(ended).toEqual(['exit code 137 (SIGKILL)'])
    expect(logged).toEqual(['Engine ended by itself, exit code 137 (SIGKILL).'])
    host.ensure().end(137)
    await vi.advanceTimersByTimeAsync(0)
    expect(ended.at(-1)).toBe('exit code 137')
  })
})

describe('how the engine process is started', () => {
  it('has the threads engineEnv gives it, the rest of the environment, and output on pipes only where it is read', () => {
    const options = engineForkOptions(false, { PATH: 'x' }, '/home/me', 'the mark ')
    expect(options).toEqual({
      serviceName: 'Query Workshop Engine',
      stdio: 'pipe',
      env: { PATH: 'x', UV_THREADPOOL_SIZE: '64', [ENGINE_LOG_MARK_VARIABLE]: 'the mark ' }
    })
  })

  it('has the limit a test sets for the memory of results, which an installed app does not take', () => {
    const env = { [RESULT_MEMORY_VARIABLE]: '1000' }
    expect(engineForkOptions(false, env, '/home/me', '').env[RESULT_MEMORY_VARIABLE]).toBe('1000')
    expect(engineForkOptions(true, env, '/home/me', '').env).not.toHaveProperty(RESULT_MEMORY_VARIABLE)
  })

  it('installed, starts in the home folder and has only its errors on a pipe', () => {
    const options = engineForkOptions(true, { PATH: 'x', UV_THREADPOOL_SIZE: '2' }, '/home/me', 'the mark ')
    expect(options).toEqual({
      serviceName: 'Query Workshop Engine',
      // What it prints otherwise is for nobody: a pipe that nobody reads would fill and hold it up.
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: 'x', UV_THREADPOOL_SIZE: '64', [ENGINE_LOG_MARK_VARIABLE]: 'the mark ' },
      cwd: '/home/me'
    })
  })
})

describe('the threads of the engine process', () => {
  it('are many more than the four a few long queries would use up', () => {
    expect(engineEnv({ PATH: 'x' })).toEqual({ PATH: 'x', UV_THREADPOOL_SIZE: '64' })
    expect(engineEnv({ UV_THREADPOOL_SIZE: '8' }).UV_THREADPOOL_SIZE).toBe('64')
    // A larger number is someone's own choice.
    expect(engineEnv({ UV_THREADPOOL_SIZE: '200' }).UV_THREADPOOL_SIZE).toBe('200')
  })
})
