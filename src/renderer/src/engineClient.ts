import { ENGINE_PORT_MESSAGE } from '../../shared/protocol'
import type { AdminRequest, EngineEvent, EngineRequest, FormatResult } from '../../shared/protocol'

type Listener = (event: EngineEvent) => void

/**
 * The renderer's end of the message port to the engine process. Requests sent
 * before the port arrives are queued; if the engine process dies, the next
 * request asks the main process to start a new one.
 */
class EngineClient {
  private port: MessagePort | null = null
  private connecting = false
  private readonly queue: EngineRequest[] = []
  private readonly listeners = new Set<Listener>()
  private readonly formats = new Map<string, { sql: string; resolve(result: FormatResult): void }>()
  private readonly replies = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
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
      port.onmessage = (message) => this.emit(message.data as EngineEvent)
      this.onConnected?.()
      for (const request of this.queue.splice(0)) port.postMessage(request)
    })

    window.querywright.onEngineExited(() => {
      this.port?.close()
      this.port = null
      this.connecting = false
      this.queue.length = 0
      this.emit({ type: 'fatal', text: 'The database engine stopped unexpectedly. Run a query to restart it.' })
    })
  }

  connect(): void {
    if (this.port || this.connecting) return
    this.connecting = true
    window.querywright.connectEngine()
  }

  send(request: EngineRequest): void {
    if (this.port) {
      this.port.postMessage(request)
    } else {
      this.queue.push(request)
      this.connect()
    }
  }

  /** Reformats a script. Never rejects: on failure the script comes back unchanged with the reason. */
  format(sql: string): Promise<FormatResult> {
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID()
      this.formats.set(requestId, { sql, resolve })
      this.send({ type: 'format', requestId, sql })
    })
  }

  /** Sends a request about databases and resolves with the engine's answer, or rejects with its error. */
  request<T = void>(request: AdminRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = crypto.randomUUID()
      this.replies.set(requestId, { resolve: resolve as (value: unknown) => void, reject })
      this.send({ ...request, requestId })
    })
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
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
      else pending?.reject(new Error(event.error))
      return
    }
    if (event.type === 'fatal') {
      // The engine is gone or never opened its database: nothing will answer these.
      for (const pending of this.formats.values()) pending.resolve({ sql: pending.sql, problems: [event.text] })
      this.formats.clear()
      for (const pending of this.replies.values()) pending.reject(new Error(event.text))
      this.replies.clear()
    }
    for (const listener of this.listeners) listener(event)
  }
}

export const engine = new EngineClient()
