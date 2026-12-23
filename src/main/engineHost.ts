/**
 * The engine's process as the main process keeps it: started when it is first needed, stopped in an
 * orderly way, and started again when it is needed after that. The failures it writes on its stderr go
 * to the log, and how it ended is told: a crash of DuckDB leaves nothing else to go by. What it prints
 * on its stdout is for development only, as DuckDB prints the SQL there when asked to.
 */
import { randomBytes } from 'node:crypto'
import { constants } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { ENGINE_INVALIDATED } from '../shared/protocol'
import type { EngineEnd } from '../shared/protocol'
import { settledWithin } from '../shared/waits'
import { EXIT_GRACE_MS, stopProcess } from './engineStop'
import type { AskableProcess, EngineStop, StoppableProcess } from './engineStop'

/** The parts of a stream of Electron's UtilityProcess this needs. */
interface PrintedOutput {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'end', listener: () => void): unknown
}

/** The parts of Electron's UtilityProcess this needs. */
export interface EngineProcess extends StoppableProcess, AskableProcess {
  readonly pid: number | undefined
  readonly stdout: PrintedOutput | null
  readonly stderr: PrintedOutput | null
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'error', listener: (type: string, location: string) => void): unknown
}

export interface EngineHostParts<P extends EngineProcess> {
  /** Starts a process, with its output on pipes, and `logMark` for it to put before what it writes for the log: see `newLogMark`. */
  fork(logMark: string): P
  /** Removes the Parquet files the process was writing. */
  removeParts(owner: P): Promise<void>
  /**
   * Told how a process ended that the page has work in: by itself, or for `cause` where it was ended for one. Not of one
   * that was asked to stop.
   */
  ended(why: string, cause?: EngineEnd): void
  /** Notes something in the log. */
  log(text: string): void
  /** What the log may have of a line the process started with `logMark` printed on its stderr, or null for nothing: see logText.ts. */
  cleaner(logMark: string): (line: string) => string | null
  /** Passes on what the process printed, as it came, to where the app was started from. */
  print?(to: 'stdout' | 'stderr', chunk: Buffer): void
  /** Stops a process: stopProcess, but for the tests. */
  stopWith?(child: P): EngineStop
  /** The system the process runs on, which says how its exit code is read: process.platform, but for the tests. */
  platform?: NodeJS.Platform
}

export interface EngineHost<P extends EngineProcess> {
  /** The process that is running, or is being stopped, if there is one. */
  current(): P | null
  /** Starts the engine process if it is not running. It owns the DuckDB instance. */
  ensure(): P
  /** True while the engine is shutting down. */
  stopping(): boolean
  /** Has the engine close its databases and end: see `stop` below. */
  stop(): Promise<void>
  /**
   * Ends the engine at once, without waiting for it to close anything, as for one with a query in it that does not stop.
   * What was committed is in the .wal files then, which DuckDB reads as the databases are opened again.
   */
  end(cause: EngineEnd): void
  /** Takes away the time the stop under way would give an engine that says it is still at work. */
  hurry(): void
  /** Does something at once or, while an engine is shutting down, when it has ended. */
  whenReady(act: () => void): void
}

/**
 * How a process ended, in a few words. Windows says how one crashed with a large number that is
 * known by its hexadecimal form, 0xC0000005 for a wrong memory access; elsewhere a process that
 * a signal ended has 128 and the signal's number, as in a shell.
 */
export function exitReason(code: number, platform: NodeJS.Platform = process.platform): string {
  const unsigned = code >>> 0
  if (platform === 'win32') return unsigned > 0xffff ? `exit code ${unsigned} (0x${unsigned.toString(16).toUpperCase()})` : `exit code ${code}`
  const signal = Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0]
  return signal ? `exit code ${code} (${signal})` : `exit code ${code}`
}

/** Hands on whole lines of what a stream gives in pieces. What it gives is taken also when nothing is done with it. */
function readLines(stream: PrintedOutput, take: (line: string) => void, pass: (chunk: Buffer) => void): void {
  const decoder = new StringDecoder('utf8')
  let rest = ''
  stream.on('data', (chunk) => {
    pass(chunk)
    const lines = (rest + decoder.write(chunk)).split(/\r?\n/)
    // Something that prints without end and without a line break must not fill the memory.
    rest = lines.pop()!.slice(-MOST_OF_A_LINE)
    for (const line of lines) take(line)
  })
  stream.on('end', () => {
    if (rest !== '') take(rest)
    rest = ''
  })
}

const MOST_OF_A_LINE = 64 * 1024

/**
 * A mark for one engine process to put before each line it writes for the log, new each time one is
 * started. DuckDB prints to the same stream, with the user's SQL and names of tables and columns, and
 * a mark that never changed could be in those, by chance or not. This one is known to the process
 * alone, so nothing DuckDB prints can have it.
 */
function newLogMark(): string {
  return `[QW ${randomBytes(12).toString('hex')}] `
}

/**
 * How long the line that says the engine ended waits for the last of what it printed. Its exit is told
 * before its streams have been read to the end, and the cause of a crash is in their last lines.
 */
export const PRINTED_DRAIN_MS = 500

/** Gives a wait for each stream to end, which lasts PRINTED_DRAIN_MS at most from when it begins. */
function allPrinted(streams: PrintedOutput[]): () => Promise<void> {
  const ended = Promise.all(streams.map((stream) => new Promise<void>((resolve) => stream.on('end', resolve))))
  return () => settledWithin([ended], PRINTED_DRAIN_MS)
}

export function createEngineHost<P extends EngineProcess>(parts: EngineHostParts<P>): EngineHost<P> {
  const { fork, removeParts, ended, log, cleaner, print, stopWith = stopProcess, platform = process.platform } = parts
  let engine: P | null = null
  /** Engines that were asked to stop. Their ending is not news to the page. */
  const stoppedOnPurpose = new WeakSet<P>()
  const givenUp = new WeakSet<P>()
  /** Engines that were ended at once, and why, until they are gone. */
  const endedFor = new Map<P, EngineEnd>()
  /** The lines that say an engine ended which are still waiting for the last of what it printed. Quitting waits for them. */
  const endsWaiting = new Set<Promise<void>>()
  /** Set while the engine is shutting down. */
  let engineStopping: Promise<void> | null = null
  let hurryEngineStop = (): void => undefined

  function ensure(): P {
    if (engine) return engine
    const logMark = newLogMark()
    const child = fork(logMark)
    child.on('spawn', () => log(`Engine started, process ${child.pid ?? 'unknown'}.`))
    // Read whether or not it is printed: a pipe nobody reads would fill and hold the engine up.
    child.stdout?.on('data', (chunk) => print?.('stdout', chunk))
    if (child.stderr) {
      const clean = cleaner(logMark)
      readLines(
        child.stderr,
        (line) => {
          const kept = clean(line)
          if (kept !== null) log(`Engine: ${kept}`)
        },
        (chunk) => print?.('stderr', chunk)
      )
    }
    const printed = allPrinted([child.stdout, child.stderr].filter((stream) => stream !== null))
    // Its third argument, a report of Node's, is left alone: it has the paths and the environment in it.
    child.on('error', (type, location) => log(`Engine failed: ${type} at ${location}`))
    child.on('exit', (code) => {
      const onPurpose = stoppedOnPurpose.has(child)
      const cause = endedFor.get(child)
      const ending = printed().then(() => {
        log(`Engine ended ${onPurpose || cause === 'asked' ? 'as asked' : cause ? 'as DuckDB could not go on' : 'by itself'}, ${exitReason(code, platform)}.`)
        endsWaiting.delete(ending)
      })
      endsWaiting.add(ending)
      // What it was writing as Parquet is unfinished, and nothing else will remove it.
      // Only its own: a newer engine may already be writing a file of its own.
      void removeParts(child)
      if (engine === child) engine = null
      // One that was given up on has been told of.
      if (!onPurpose && !givenUp.has(child)) ended(exitReason(code, platform), cause)
      endedFor.delete(child)
    })
    child.on('message', (message) => {
      if ((message as { type?: unknown } | null)?.type === ENGINE_INVALIDATED) endNow(child, 'invalidated')
    })
    engine = child
    return child
  }

  /** Ends a process at once. One that not even that ends is given up on, so that the next can be started. */
  function endNow(child: P, cause: EngineEnd): void {
    if (engine !== child || stoppedOnPurpose.has(child) || endedFor.has(child)) return
    endedFor.set(child, cause)
    try {
      child.kill()
    } catch {
      // Gone already.
    }
    setTimeout(() => {
      if (engine !== child || stoppedOnPurpose.has(child)) return
      log('Engine given up on: it did not end.')
      engine = null
      givenUp.add(child)
      void removeParts(child)
      ended('it did not end', cause)
    }, EXIT_GRACE_MS)
  }

  /** When the log has every line that says an engine ended, which waits PRINTED_DRAIN_MS at most. */
  const endsLogged = async (): Promise<void> => void (await Promise.all(endsWaiting))

  /**
   * Has the engine close its databases and end, so that what was committed is in
   * the files themselves. Resolves when the process is gone: an engine that does
   * not answer is killed after a few seconds, and one that goes on saying it is
   * still writing its databases out is waited for, for some minutes at most.
   * Quitting has the log written out once this resolves, so it waits for the line that says how an
   * engine ended too, also for one that crashed just before, when there is no engine left to stop.
   */
  function stop(): Promise<void> {
    if (engineStopping) return engineStopping
    const child = engine
    if (!child) return endsLogged()
    stoppedOnPurpose.add(child)
    const stopped = stopWith(child)
    hurryEngineStop = stopped.hurry
    const stopping = stopped.then(async () => {
      await endsLogged()
      // One that would not even be killed is given up on, and what it was writing with it.
      if (engine === child) {
        log('Engine given up on: it did not end.')
        engine = null
        void removeParts(child)
      }
      engineStopping = null
      hurryEngineStop = () => undefined
    })
    engineStopping = stopping
    return stopping
  }

  return {
    current: () => engine,
    ensure,
    stopping: () => engineStopping !== null,
    stop,
    end(cause) {
      if (engine) endNow(engine, cause)
    },
    hurry: () => hurryEngineStop(),
    whenReady(act) {
      if (engineStopping) void engineStopping.then(act)
      else act()
    }
  }
}
