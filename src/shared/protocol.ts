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
  /**
   * Where in the column's values there are numbers that may arrive as text
   * (BIGINT, DECIMAL and the like), so that they can be written as numbers
   * again. Absent when there are none.
   */
  numbers?: NumberShape
}

export type NumberShape =
  | 'number'
  | { list: NumberShape }
  | { struct: { [field: string]: NumberShape } }
  /** A map arrives as a list of `{key, value}`. */
  | { map: { key?: NumberShape; value?: NumberShape } }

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
  /** The database file, or null for an in-memory database. */
  path: string | null
  readOnly: boolean
  objects: CatalogObject[]
}

export type RunStatus = 'ok' | 'error' | 'cancelled'

export interface RunRequest {
  type: 'run'
  /** Each query tab has its own DuckDB connection, as in SSMS. */
  tabId: string
  runId: string
  sql: string
  /**
   * The database the tab expects to be in. Used only when the engine has to
   * make the tab a new connection; an existing connection keeps its own.
   */
  database?: string
  /**
   * `estimated`: nothing is run; each statement's plan is reported instead.
   * `actual`: the script is run as usual, and each statement's plan is
   * reported with what every operator really did.
   */
  plan?: 'estimated' | 'actual'
}

/** One operator of a query plan, with the operators that feed it. */
export interface PlanNode {
  /** DuckDB's name for the operator, such as `HASH_JOIN`. */
  name: string
  /** What DuckDB says about it, in its own words: the table, the filter, the join condition. */
  details: { key: string; value: string }[]
  /** Rows the optimizer expected. */
  estimatedRows: number | null
  /** Rows it really produced, and the time it took; null in an estimated plan. */
  rows: number | null
  seconds: number | null
  children: PlanNode[]
}

export interface QueryPlan {
  /** False for a plan of a query that was not run. */
  actual: boolean
  sql: string
  /** How long the query took, when it was run. */
  seconds: number | null
  root: PlanNode
}

/** The words DuckDB knows, for the editor's suggestions. */
export interface Vocabulary {
  /** Lower-case. `reserved` ones cannot be used as a name without quotes. */
  keywords: { name: string; reserved: boolean }[]
  /**
   * `table`: usable after FROM. `value`: usable in an expression. Some, like
   * range, are both.
   */
  functions: { name: string; kind: 'scalar' | 'aggregate' | 'table' | 'macro'; table: boolean; value: boolean }[]
}

/** The scripts Object Explorer can write for a table or view. */
export type ScriptAction = 'selectTop' | 'summarize' | 'create' | 'select' | 'insert' | 'drop'

/** Requests about databases and connections. Each is answered by one `reply` event. */
export type AdminRequest =
  | {
      type: 'attach'
      path: string
      readOnly: boolean
      create: boolean
      alias?: string
      /** Names the new database must not be given, because they mean another database to the user. */
      reserved?: string[]
    }
  | { type: 'detach'; name: string }
  | { type: 'setReadOnly'; name: string; readOnly: boolean }
  | { type: 'useDatabase'; tabId: string; database: string }
  /**
   * Runs a query again in its query window and writes all of its result to a
   * Parquet file. `runId` is what a `cancel` names. `part` is the name the file
   * is written under until it is complete. Answered with an `ExportResult`.
   */
  | { type: 'exportParquet'; tabId: string; runId: string; source: ResultSource; path: string; part: string; database?: string }
  /** Answered with the script's text. */
  | { type: 'script'; action: ScriptAction; database: string; schema: string; name: string }

/** The query a result is of. */
export interface ResultSource {
  sql: string
  /** The database and schema it ran in. Run anywhere else, it could read other tables of the same name. */
  context: string
}

export interface ExportResult {
  /** Rows written. */
  rows: number
  /** True when it was cancelled; no file was written. */
  cancelled: boolean
}

export interface AttachResult {
  name: string
  readOnly: boolean
  /** True when the file was attached already and nothing was done. */
  alreadyAttached: boolean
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
  | (AdminRequest & { requestId: string })
  | { type: 'cancel'; tabId: string; runId: string }
  | { type: 'closeTab'; tabId: string }
  | { type: 'refreshCatalog' }

interface RunScoped {
  tabId: string
  runId: string
}

export type RunEvent =
  /** `source` is there when the result is of a query that can be run again to write the result to a file. */
  | (RunScoped & { type: 'resultStart'; resultId: number; columns: ColumnInfo[]; source?: ResultSource })
  | (RunScoped & { type: 'rows'; resultId: number; rows: CellValue[][] })
  | (RunScoped & { type: 'resultEnd'; resultId: number; rowCount: number; truncated: boolean })
  | (RunScoped & { type: 'message'; severity: 'info' | 'error'; text: string })
  | (RunScoped & { type: 'plan'; planId: number; plan: QueryPlan })
  /** `database` is the tab's current database once the run is over; a script may have changed it. */
  | (RunScoped & { type: 'runEnd'; status: RunStatus; elapsedMs: number; database: string })

export type EngineEvent =
  | RunEvent
  | { type: 'ready'; duckdbVersion: string; database: string }
  | { type: 'fatal'; text: string }
  | { type: 'catalog'; catalog: CatalogDatabase[] }
  | ({ type: 'formatted'; requestId: string } & FormatResult)
  | ({ type: 'vocabulary' } & Vocabulary)
  | { type: 'reply'; requestId: string; ok: true; value: unknown }
  | { type: 'reply'; requestId: string; ok: false; error: string }

/** How a script file is stored. The ones with a mark at the start of the file are kept that way. */
export type TextEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be'

export interface TextFile {
  text: string
  /** The encoding to save it in again. */
  encoding: TextEncoding
  /** True when the file was in an old one-byte encoding, and saving will make it UTF-8. */
  converted: boolean
}

export type AppCommand =
  | 'execute'
  | 'cancel'
  | 'newQuery'
  | 'closeQuery'
  | 'nextQuery'
  | 'previousQuery'
  | 'toggleResults'
  | 'format'
  | 'openDatabase'
  | 'openDatabaseReadOnly'
  | 'newDatabase'
  | 'saveResults'
  | 'openFile'
  | 'saveFile'
  | 'saveFileAs'
  | 'clearRecent'
  | 'estimatedPlan'
  | 'toggleActualPlan'

/** Exposed on `window.querywright` by the preload script. */
export interface QuerywrightApi {
  platform: string
  /** Where a file dropped on the window is on disk, or '' if it is not a file on disk. */
  pathForFile(file: File): string
  /** Shows a file dialog. Resolves to the chosen path, or null if the user cancelled. */
  chooseDatabase(mode: 'open' | 'create'): Promise<string | null>
  /** Shows the Open dialog. Resolves to the files picked; none if the user cancelled. */
  chooseFiles(): Promise<string[]>
  /** Shows the Save As dialog for a script. Resolves to null if the user cancelled. */
  chooseSavePath(suggestedName: string): Promise<string | null>
  readTextFile(path: string): Promise<TextFile>
  /** Replaces the file's contents, or leaves the file as it was if that fails. */
  writeTextFile(path: string, text: string, encoding: TextEncoding): Promise<void>
  /** Asks whether to save a script's changes before its window closes. */
  confirmSave(name: string): Promise<'save' | 'discard' | 'cancel'>
  /** Tells the main process whether Query > Include Actual Execution Plan is ticked. */
  setActualPlan(on: boolean): void
  /** Tells the main process what File > Open Recent should list, most recent first. */
  setRecentFiles(paths: string[]): void
  /** Called when a file is picked from File > Open Recent. Returns a function that removes the listener. */
  onOpenRecent(callback: (path: string) => void): () => void
  /**
   * True when the file is gone although its folder is there. False for a file
   * that cannot be looked at right now, such as one on a drive that is not connected.
   */
  fileIsGone(path: string): Promise<boolean>
  /** Puts text on the clipboard. */
  copyText(text: string): void
  /**
   * Asks where to save results and opens that file for writing. Resolves to
   * null if the user cancelled. The file appears under its name only once
   * `endExport(id, true)` has succeeded. `parquet` says whether to offer
   * Parquet; for a Parquet file nothing is opened and `id` is null, because
   * the engine writes it, under the name `part` until it is complete.
   */
  startExport(suggestedName: string, parquet: boolean): Promise<{ id: number | null; path: string; part?: string } | null>
  /** Says the engine is done with the file it was writing under the name `part`. */
  parquetDone(part: string): void
  /** Appends text to a file opened by `startExport`. */
  writeExport(id: number, text: string): Promise<void>
  /** Finishes the file, or with `keep` false throws away what was written. */
  endExport(id: number, keep: boolean): Promise<void>
  /** Asks the main process for a message port to the engine. */
  connectEngine(): void
  /** Returns a function that removes the listener. */
  onCommand(callback: (command: AppCommand) => void): () => void
  onEngineExited(callback: () => void): void
}

/** `window.postMessage` marker the preload uses to hand the engine port to the page. */
export const ENGINE_PORT_MESSAGE = 'querywright:engine-port'
