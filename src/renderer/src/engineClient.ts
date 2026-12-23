import { ENGINE_PORT_MESSAGE } from '../../shared/protocol'
import type { AdminRequest, EngineEnd, EngineEvent, EngineRequest, FormatResult, PieceLine } from '../../shared/protocol'
import { EngineError } from './engineErrors'

/** What is said of an engine that has ended. */
function endedText(why: string, cause: EngineEnd | undefined): string {
  if (cause === 'asked') return 'The database engine was restarted, as you asked. What it was running was ended with it.'
  if (cause === 'invalidated') {
    return 'DuckDB met an error after which it runs nothing more in any database, so the database engine was stopped. Run a query to restart it.'
  }
  // How it ended, where that is known, is for whoever is told of the problem.
  return `The database engine stopped unexpectedly${why ? ` (${why})` : ''}. Run a query to restart it.`
}

type Listener = (event: EngineEvent) => void

/**
 * The renderer's end of the message port to the engine process. Requests sent
 * before the port arrives are queued; if the engine process dies, the next
 * request asks the main process to start a new one.
 */
class EngineClient {
  private port: MessagePort | null = null
  /** True from asking the main process for a connection until its port arrives. */
  private connecting = false
  /**
   * True from the engine process's death until something is meant for the next one: a request
   * that starts or waits for a new engine, or the port of one. Until then a cancel or a closed
   * window can only be about the engine that died.
   */
  private stopped = false
  /**
   * Requests waiting for the connection. A function is a request that is only made up as it is
   * sent, so that it goes by what has been sent ahead of it, `onConnected`'s requests included.
   */
  private readonly queue: (EngineRequest | (() => EngineRequest))[] = []
  private readonly listeners = new Set<Listener>()
  private readonly formats = new Map<string, { sql: string; resolve(result: FormatResult): void }>()
  private readonly replies = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  /**
   * Every query window this page has asked the engine anything about. After a reload the engine
   * still has the connections of the page before, and this tells this page's own windows from
   * those, even one that was opened and sent a run before the page's state has it.
   */
  private readonly tabIds = new Set<string>()
  /**
   * Called each time a connection to the engine opens. What it sends reaches
   * the engine ahead of every request that was waiting for the connection.
   */
  onConnected: (() => void) | null = null

  constructor() {
    window.addEventListener('message', (event) => {
      if (event.source !== window || event.data?.type !== ENGINE_PORT_MESSAGE) return
      const [port] = event.ports
      if (!port) return
      this.port?.close()
      this.port = port
      this.connecting = false
      // Whatever the page asks from here on is for this engine, which is alive.
      this.stopped = false
      port.onmessage = (message) => {
        const said = message.data as EngineEvent
        if (said.type === 'ending') port.postMessage({ type: 'endingHeard' } satisfies EngineRequest)
        else this.emit(said)
      }
      this.onConnected?.()
      for (const request of this.queue.splice(0)) port.postMessage(typeof request === 'function' ? request() : request)
    })

    window.queryWorkshop.onEngineExited((why, cause) => {
      this.port?.close()
      this.port = null
      // A connection that was asked for is left to come: the main process answers it with a port
      // to an engine that is alive, as the one that ended is no longer there to be given out.
      // Asking again meanwhile would bring a second port, and with it the replacing of the first
      // and a second start of the connection in the new engine.
      this.stopped = true
      this.queue.length = 0
      this.emit({ type: 'fatal', text: endedText(why, cause), stopped: true, ...(cause === 'asked' ? { restarted: true } : {}) })
      // The user is waiting for it. After any other end the next one is started by the next query, so that one that ends
      // again and again is not started again and again.
      if (cause === 'asked') this.connect()
    })
  }

  connect(): void {
    // Even if a connection is already on its way, what comes next is for the engine it reaches.
    this.stopped = false
    if (this.port || this.connecting) return
    this.connecting = true
    window.queryWorkshop.connectEngine()
  }

  /** The query windows this page has asked the engine anything about, as above. */
  get addressedTabs(): ReadonlySet<string> {
    return this.tabIds
  }

  send(request: EngineRequest): void {
    this.note(request)
    // Closing a window or cancelling its run is about a connection or a run in the engine that
    // died, and both went with it. Starting a new engine for them would reopen and lock every
    // database file for a request that has nothing left to do.
    if (this.stopped && (request.type === 'closeTab' || request.type === 'cancel')) return
    if (this.port) {
      this.port.postMessage(request)
    } else {
      this.queue.push(request)
      this.connect()
    }
  }

  /**
   * Reformats a script, or the piece of one that `pieces` says the place of. Never rejects: on
   * failure it comes back unchanged with the reason.
   */
  format(sql: string, pieces?: PieceLine[]): Promise<FormatResult> {
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID()
      this.formats.set(requestId, { sql, resolve })
      this.send({ type: 'format', requestId, sql, pieces })
    })
  }

  /**
   * Sends a request about databases and resolves with the engine's answer, or rejects with its error.
   * Given a function, the request is made up only when it is sent: if it waits for the connection,
   * that is after what `onConnected` sends.
   */
  request<T = void>(request: AdminRequest | (() => AdminRequest)): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = crypto.randomUUID()
      this.replies.set(requestId, { resolve: resolve as (value: unknown) => void, reject })
      const build = (): EngineRequest => {
        const built: EngineRequest = { ...(typeof request === 'function' ? request() : request), requestId }
        this.note(built)
        return built
      }
      if (this.port) {
        this.port.postMessage(build())
      } else {
        this.queue.push(build)
        this.connect()
      }
    })
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private note(request: EngineRequest): void {
    if ('tabId' in request && typeof request.tabId === 'string') this.tabIds.add(request.tabId)
  }

  private emit(event: EngineEvent): void {
    if (event.type === 'formatted') {
      this.formats.get(event.requestId)?.resolve({ sql: event.sql, problems: event.problems })
      this.formats.delete(event.requestId)
      return
    }
    if (event.type === 'reply') {
      const pending = this.replies.get(event.requestId)
      this.replies.delete(event.requestId)
      if (event.ok) pending?.resolve(event.value)
      else pending?.reject(new EngineError(event.error, event.untouched === true, event.transactions))
      return
    }
    if (event.type === 'fatal') {
      // The engine is gone or never opened its database: nothing will answer these.
      for (const pending of this.formats.values()) pending.resolve({ sql: pending.sql, problems: [{ text: event.text }] })
      this.formats.clear()
      for (const pending of this.replies.values()) pending.reject(new Error(event.text))
      this.replies.clear()
    }
    for (const listener of this.listeners) listener(event)
  }
}

/** The part of the client that asks the engine for things, which is what the page's modules are given. */
export type Engine = Pick<EngineClient, 'send' | 'request'>

export const engine = new EngineClient()
