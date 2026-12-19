/**
 * Entry point of the engine: an Electron utility process that owns the DuckDB
 * instance. The main process hands it a message port per renderer connection;
 * requests and results then flow directly between renderer and engine.
 */
import type { MessagePortMain } from 'electron'
import type { EngineEvent, EngineRequest } from '../shared/protocol'
import { EngineSession } from './session'

let port: MessagePortMain | null = null
let lastCatalog = ''

const sessionReady = EngineSession.open(process.env.DUCKSTUDIO_DATABASE || ':memory:')
// Reported to the renderer when it connects; this only keeps the rejection handled.
sessionReady.catch(() => undefined)

function openFailure(error: unknown): string {
  return `Could not open the database: ${error instanceof Error ? error.message : String(error)}`
}

function post(event: EngineEvent): void {
  port?.postMessage(event)
}

async function pushCatalog(session: EngineSession, force: boolean): Promise<void> {
  try {
    const catalog = await session.catalog()
    const serialized = JSON.stringify(catalog)
    if (!force && serialized === lastCatalog) return
    lastCatalog = serialized
    post({ type: 'catalog', catalog })
  } catch (error) {
    console.error('Catalog refresh failed:', error)
  }
}

async function handle(request: EngineRequest): Promise<void> {
  let session: EngineSession
  try {
    session = await sessionReady
  } catch (error) {
    // The database never opened. A run must still be answered, or its tab waits forever.
    if (request.type === 'run') {
      const scope = { tabId: request.tabId, runId: request.runId }
      post({ ...scope, type: 'message', severity: 'error', text: openFailure(error) })
      post({ ...scope, type: 'runEnd', status: 'error', elapsedMs: 0 })
    } else if (request.type === 'format') {
      post({ type: 'formatted', requestId: request.requestId, sql: request.sql, problems: [openFailure(error)] })
    }
    return
  }
  switch (request.type) {
    case 'run':
      await session.run(request, post)
      await pushCatalog(session, false)
      break
    case 'cancel':
      session.cancel(request.tabId, request.runId)
      break
    case 'closeTab':
      session.closeTab(request.tabId)
      break
    case 'format': {
      const unchanged = { type: 'formatted' as const, requestId: request.requestId, sql: request.sql }
      try {
        post({ ...unchanged, ...(await session.format(request.sql)) })
      } catch (error) {
        post({ ...unchanged, problems: [error instanceof Error ? error.message : String(error)] })
      }
      break
    }
    case 'refreshCatalog':
      await pushCatalog(session, true)
      break
  }
}

process.parentPort.on('message', (message) => {
  const [newPort] = message.ports
  if (!newPort) return

  // A new port means the renderer (re)connected; the old one is dead, and so
  // is every run it started: the new page knows nothing about them.
  void sessionReady.then((session) => session.cancelAll()).catch(() => undefined)
  port?.close()
  port = newPort
  newPort.on('message', (event) => {
    handle(event.data as EngineRequest).catch((error) => {
      console.error('Engine request failed:', error)
    })
  })
  newPort.start()

  sessionReady.then(
    (session) => {
      if (port !== newPort) return
      post({ type: 'ready', duckdbVersion: session.duckdbVersion, database: session.database })
      void pushCatalog(session, true)
    },
    (error) => {
      if (port !== newPort) return
      post({ type: 'fatal', text: openFailure(error) })
    }
  )
})
