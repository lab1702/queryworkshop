/**
 * Messages exchanged between the renderer and the engine process, and the API
 * the preload script exposes to the renderer. Everything here must survive a
 * structured clone, so only plain JSON-like values are allowed.
 */

export type CellValue = null | boolean | number | string | CellValue[] | { [key: string]: CellValue }

export interface ColumnInfo {
  name: string
  /** DuckDB type as text, for example `DECIMAL(10,2)`. */
  type: string
  align: 'left' | 'right'
}

export interface CatalogColumn {
  name: string
  type: string
  nullable: boolean
}

export interface CatalogObject {
  kind: 'table' | 'view'
  schema: string
  name: string
  columns: CatalogColumn[]
}

export interface CatalogDatabase {
  name: string
  objects: CatalogObject[]
}

export type RunStatus = 'ok' | 'error' | 'cancelled'

export interface RunRequest {
  type: 'run'
  /** Each query tab has its own DuckDB connection, as in SSMS. */
  tabId: string
  runId: string
  sql: string
}

export interface FormatResult {
  /** The script, with every batch that could be formatted reformatted. */
  sql: string
  /** Why a batch was left as it was, one entry per such batch. */
  problems: string[]
}

export type EngineRequest =
  | RunRequest
  | { type: 'format'; requestId: string; sql: string }
  | { type: 'cancel'; tabId: string; runId: string }
  | { type: 'closeTab'; tabId: string }
  | { type: 'refreshCatalog' }

interface RunScoped {
  tabId: string
  runId: string
}

export type RunEvent =
  | (RunScoped & { type: 'resultStart'; resultId: number; columns: ColumnInfo[] })
  | (RunScoped & { type: 'rows'; resultId: number; rows: CellValue[][] })
  | (RunScoped & { type: 'resultEnd'; resultId: number; rowCount: number; truncated: boolean })
  | (RunScoped & { type: 'message'; severity: 'info' | 'error'; text: string })
  | (RunScoped & { type: 'runEnd'; status: RunStatus; elapsedMs: number })

export type EngineEvent =
  | RunEvent
  | { type: 'ready'; duckdbVersion: string; database: string }
  | { type: 'fatal'; text: string }
  | { type: 'catalog'; catalog: CatalogDatabase[] }
  | ({ type: 'formatted'; requestId: string } & FormatResult)

export type AppCommand =
  | 'execute'
  | 'cancel'
  | 'newQuery'
  | 'closeQuery'
  | 'nextQuery'
  | 'previousQuery'
  | 'toggleResults'
  | 'format'

/** Exposed on `window.duckstudio` by the preload script. */
export interface DuckStudioApi {
  platform: string
  /** Asks the main process for a message port to the engine. */
  connectEngine(): void
  /** Returns a function that removes the listener. */
  onCommand(callback: (command: AppCommand) => void): () => void
  onEngineExited(callback: () => void): void
}

/** `window.postMessage` marker the preload uses to hand the engine port to the page. */
export const ENGINE_PORT_MESSAGE = 'duckstudio:engine-port'
