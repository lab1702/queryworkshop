import { ENGINE_PORT_MESSAGE } from '../../shared/protocol'
import type { EngineEvent, EngineRequest } from '../../shared/protocol'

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

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}

export const engine = new EngineClient()
