import { ENGINE_PORT_MESSAGE } from '../../shared/protocol'
import type { EngineEvent, EngineRequest, FormatResult } from '../../shared/protocol'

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

  constructor() {
    window.addEventListener('message', (event) => {
      if (event.source !== window || event.data?.type !== ENGINE_PORT_MESSAGE) return
      const [port] = event.ports
      if (!port) return
      this.port?.close()
      this.port = port
      this.connecting = false
      port.onmessage = (message) => this.emit(message.data as EngineEvent)
      for (const request of this.queue.splice(0)) port.postMessage(request)
    })

    window.duckstudio.onEngineExited(() => {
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
    window.duckstudio.connectEngine()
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
    if (event.type === 'fatal') {
      // The engine is gone or never opened its database: nothing will answer these.
      for (const pending of this.formats.values()) pending.resolve({ sql: pending.sql, problems: [event.text] })
      this.formats.clear()
    }
    for (const listener of this.listeners) listener(event)
  }
}

export const engine = new EngineClient()
