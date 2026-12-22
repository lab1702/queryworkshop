/** Starts the engine's entry point as the main process would, over a session that a test makes up. */
import { vi } from 'vitest'
import type { EngineEvent, EngineRequest } from '../src/shared/protocol'

/** The page's end of a port, as the engine sees it. */
class Page {
  readonly posted: EngineEvent[] = []
  private listener: (event: { data: unknown }) => void = () => undefined

  postMessage(event: EngineEvent): void {
    this.posted.push(event)
  }
  on(_event: 'message', listener: (event: { data: unknown }) => void): void {
    this.listener = listener
  }
  start(): void {}
  close(): void {}

  /** Sends the engine a request, as the page does. */
  ask(request: EngineRequest): void {
    this.listener({ data: request })
  }
  /** What the engine has said of a type. */
  told<Type extends EngineEvent['type']>(type: Type): Extract<EngineEvent, { type: Type }>[] {
    return this.posted.filter((event): event is Extract<EngineEvent, { type: Type }> => event.type === type)
  }
}

const parent = process as unknown as { parentPort?: unknown }

/** The engine, with a page connected to it. Call `stopEngine` after the test. */
export async function startEngine(session: Record<string, unknown>): Promise<{
  page: Page
  /** Connects another page, as after a reload. */
  connect: () => Promise<Page>
  /** Sends what the main process sends. */
  send: (data: unknown) => void
  /** What the main process was sent. */
  toMain: Record<string, unknown>[]
}> {
  let onMessage: (message: { data: unknown; ports: Page[] }) => void = () => undefined
  const toMain: Record<string, unknown>[] = []
  parent.parentPort = {
    on: (_event: 'message', listener: typeof onMessage) => (onMessage = listener),
    postMessage: (message: Record<string, unknown>) => toMain.push(message)
  }
  const whole = {
    duckdbVersion: 'v1',
    database: 'memory',
    cancelAll: () => undefined,
    catalog: async () => [],
    memoryTables: () => [],
    vocabulary: async () => ({ keywords: [], functions: [], types: [] }),
    tabsInTransaction: async () => [],
    askedSoFar: () => 0,
    tabDatabaseList: () => [],
    openTransaction: async () => false,
    transactionFailed: () => false,
    ...session
  }
  vi.resetModules()
  vi.doMock('../src/engine/session', () => ({ EngineSession: { open: async () => whole } }))
  await import('../src/engine/index')
  const connect = async (): Promise<Page> => {
    const page = new Page()
    onMessage({ data: null, ports: [page] })
    // The last thing a page that connects is told.
    await vi.waitFor(() => {
      if (page.told('transactions').length === 0) throw new Error('not connected yet')
    })
    return page
  }
  return { page: await connect(), connect, send: (data) => onMessage({ data, ports: [] }), toMain }
}

export function stopEngine(): void {
  delete parent.parentPort
  vi.doUnmock('../src/engine/session')
  vi.resetModules()
}
