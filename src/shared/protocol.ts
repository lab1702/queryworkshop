/**
 * Messages exchanged between the renderer and the engine process, and the API
 * the preload script exposes to the renderer. Everything here must survive a
 * structured clone, so only plain JSON-like values are allowed.
 */

import type { CloseRisks } from './closing'
import type { FileColumns } from './fileSources'

export type CellValue = null | boolean | number | string | CellValue[] | { [key: string]: CellValue }

export interface ColumnInfo {
  name: string
  /** DuckDB type as text, for example `DECIMAL(10,2)`. */
  type: string
  align: 'left' | 'right'
  /**
   * Where in the column's values there are numbers that may arrive as text
   * (BIGINT, DECIMAL and the like), so that they can be written as numbers
   * again. Absent when there are none. It also says where there are JSON
   * values, which arrive as their text, so that they can be written as JSON.
   */
  numbers?: NumberShape
}

export type NumberShape =
  | 'number'
  /** A JSON value, as its text. */
  | 'json'
  | { list: NumberShape }
  /** An unnamed struct (row(...)) arrives as a list of its fields; its numbers are then listed by their place, '0', '1', ... */
  | { struct: { [field: string]: NumberShape } }
  /** A map arrives as a list of `{key, value}`. */
  | { map: { key?: NumberShape; value?: NumberShape } }
  /** A union arrives as `{tag, value}`; listed are the members with numbers in them, by tag. */
  | { union: { [tag: string]: NumberShape } }

export interface CatalogColumn {
  name: string
  type: string
  nullable: boolean
  /** Set for a column of the table's primary key, which may have others in it. */
  primaryKey?: true
  /** The tables its foreign keys are to, once each; left out when it is in none. */
  references?: { schema: string; name: string }[]
  /** Set for a generated column, whose value is worked out from others. */
  generated?: true
  /** Set where a UNIQUE constraint is on this column alone. */
  unique?: true
  /** The expression of its DEFAULT, as SQL has it; left out when there is none. */
  default?: string
  /** The CHECK constraints it is in, and the UNIQUE ones with others in them, as SQL has them; left out when it is in none. */
  constraints?: string[]
  /** What COMMENT ON says of it; left out when there is none, here and below. */
  comment?: string
}

/** An index made with CREATE INDEX. The ones DuckDB makes for a key are not listed. */
export interface CatalogIndex {
  name: string
  unique: boolean
  /** The columns and expressions it is on, as SQL has them; empty where the database does not say. */
  on: string[]
  comment?: string
}

/** A trigger, which is made on one table. */
export interface CatalogTrigger {
  name: string
  /** When it fires, as `AFTER UPDATE OF total`. */
  when: string
  /** Its CREATE statement, which has what it does. */
  sql: string
}

export interface CatalogSequence {
  schema: string
  name: string
  /** The value it was made to start with, and by how much each is more than the one before it. */
  start: string
  increment: string
  comment?: string
}

/** A type made with CREATE TYPE. */
export interface CatalogType {
  schema: string
  name: string
  /** What it is made of, as `ENUM('sad', 'ok')`; cut short where that is very long. */
  definition: string
  comment?: string
}

export interface CatalogObject {
  kind: 'table' | 'view'
  schema: string
  name: string
  columns: CatalogColumn[]
  /** Left out for a table without any. */
  indexes?: CatalogIndex[]
  /** Left out for a table without any. */
  triggers?: CatalogTrigger[]
  comment?: string
}

/** One parameter of a macro, as DuckDB lists it. */
export interface MacroParameter {
  name: string
  /** The type the macro declares for it, or null when it declares none. */
  type: string | null
}

/**
 * A macro made with CREATE MACRO. Overloads of one name are one macro, as DuckDB
 * makes them in one statement and drops them together. DuckDB does not say which
 * parameters have defaults here; `script` finds that out when it is asked for one.
 */
export interface CatalogMacro {
  schema: string
  name: string
  /** True for a table macro, used after FROM; false for one used in an expression. */
  table: boolean
  /** Each overload's parameters, in order. */
  overloads: MacroParameter[][]
  comment?: string
}

export interface CatalogDatabase {
  name: string
  /** The database file, or null for an in-memory database. */
  path: string | null
  readOnly: boolean
  /**
   * False when the database was attached as a kind that its path alone does not open (not DuckDB's
   * own or SQLite, which DuckDB knows by their headers), or with a key or other
   * options, so that attaching its path again would not open it as it is. The app does not remember
   * such a database. Left out for one that can be reopened.
   */
  reopenable?: false
  objects: CatalogObject[]
  macros: CatalogMacro[]
  /** Left out when there are none. */
  sequences?: CatalogSequence[]
  /** Left out when there are none. */
  types?: CatalogType[]
  /** The names of its schemas but for main, those with nothing in them too; left out when there are none. */
  schemas?: string[]
  /**
   * Why what is in the database could not be read, as when another program has its file locked; its lists are then
   * empty, and the other databases are listed all the same.
   */
  problem?: string
}

export type RunStatus = 'ok' | 'error' | 'cancelled'

/**
 * Where a piece of a text begins: at line `line` of the text, which is line `script` of the script it was taken
 * from, or at `column` of it when the piece starts further on in the line.
 */
export interface PieceLine {
  line: number
  script: number
  column?: number
}

/** A place in a script, both counted from 1. A column counts UTF-16 units, as the editor does. */
export interface ScriptPlace {
  line: number
  column: number
}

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
   * The file of `database` as the page knows it, by the path the engine gave, or null for one
   * without a file. A tab without a connection has nothing else to tell its database from another
   * attached under the same name since, and nothing is run when the files differ. Absent when the
   * page does not know.
   */
  file?: string | null
  /**
   * Where in the script the pieces of `sql` begin, in order, when only what was selected is run,
   * so that messages give the script's own line numbers. Absent when `sql` is the whole script.
   */
  pieces?: PieceLine[]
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
  /**
   * Rows it really produced, and the time it took, added up over all threads: it can be more than the query took. Null in
   * an estimated plan, and where DuckDB does not measure them.
   */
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

/** One way to call a function. Overloads that differ only in the types they take are one. */
export interface FunctionSignature {
  /** In order; of a table function its options are among them, after what it must be given. */
  parameters: { name: string; types: string[] }[]
  /** The type of any more arguments it takes after those, or null when it takes none. */
  more: string | null
  /** The types it can give; none for a table function, whose columns DuckDB does not say. */
  returns: string[]
  /** Whether it is called after FROM, and not in an expression. */
  table: boolean
}

/** What DuckDB says of one of its functions. */
export interface FunctionHelp {
  name: string
  description: string | null
  /** One call of it, as an example. */
  example: string | null
  signatures: FunctionSignature[]
}

/** One of DuckDB's settings, for SET, RESET and PRAGMA. Its value is not told: it can be a password. */
export interface Setting {
  name: string
  type: string
  description: string
}

/** The words DuckDB knows, for the editor's suggestions. */
export interface Vocabulary {
  /** Lower-case. `reserved` ones cannot be used as a name without quotes. */
  keywords: { name: string; reserved: boolean }[]
  /**
   * DuckDB's own functions and macros, the ones an extension brings included; not the user's macros,
   * which the catalog lists with their databases and schemas. `table`: usable after FROM.
   * `value`: usable in an expression. Some, like range, are both.
   */
  functions: { name: string; kind: 'scalar' | 'aggregate' | 'table' | 'macro'; table: boolean; value: boolean }[]
  /** Lower-case. The names of DuckDB's own types that are not keywords, such as date and uuid, for after `::`. */
  types: string[]
  /** How the functions are called and what they do. */
  help: FunctionHelp[]
  settings: Setting[]
  /** The calls that only PRAGMA takes, such as table_info. `arguments`: whether it is given any. */
  pragmas: { name: string; arguments: boolean }[]
}

/** The scripts Object Explorer can write for a table or view. Only a view has `createOrReplace`: a table's rows would go with it. */
export type ScriptAction = 'selectTop' | 'summarize' | 'create' | 'createOrReplace' | 'select' | 'insert' | 'drop'

/** The scripts Object Explorer can write for a macro. */
export type MacroScriptAction = 'create' | 'createOrReplace' | 'select' | 'drop'

/** What else Object Explorer can write a script for, and which. */
export type PartKind = 'index' | 'trigger' | 'sequence' | 'type' | 'schema'
export type PartScriptAction = 'create' | 'drop'

/** Requests about databases and connections. Each is answered by one `reply` event. */
export type AdminRequest =
  | {
      type: 'attach'
      path: string
      readOnly: boolean
      create: boolean
      alias?: string
      /**
       * The databases listed as not available, each with its file. Their names still mean
       * those databases to the user: the file being opened gets its name back if it is the
       * file of one of them, by whatever path it was reached, and is given the name of none
       * of the others.
       */
      unavailable?: { name: string; path: string }[]
    }
  /**
   * `discard` is the path of the database's file, to be deleted as well. Refused when the database is in another
   * file by now, or has anything in it. Answered with why the file could not be deleted, or null.
   */
  | { type: 'detach'; name: string; discard?: string }
  | { type: 'setReadOnly'; name: string; readOnly: boolean }
  | { type: 'useDatabase'; tabId: string; database: string }
  /**
   * Runs a query again in its query window and writes all of its result to a
   * Parquet file. `runId` is what a `cancel` names. `part` is the name the file
   * is written under until it is complete. Answered with an `ExportResult`.
   */
  | { type: 'exportParquet'; tabId: string; runId: string; source: ResultSource; path: string; part: string; database?: string; file?: string | null }
  /** Answered with the script's text. */
  | { type: 'script'; action: ScriptAction; database: string; schema: string; name: string }
  /** Answered with the script's text. A table macro and another macro may have the same name: `table` says which. */
  | { type: 'scriptMacro'; action: MacroScriptAction; database: string; schema: string; name: string; table: boolean }
  /** Answered with the script's text. `table` is that of a trigger. The `schema` of a schema is its own name. */
  | { type: 'scriptPart'; action: PartScriptAction; kind: PartKind; database: string; schema: string; name: string; table?: string }
  /**
   * Makes the triggers of the database `from` again in `to`, to which all else of it has been copied. Answered with the
   * `LostTrigger`s, those that could not be made.
   */
  | { type: 'copyTriggers'; from: string; to: string }
  /** Answered with the `SkippedRows` of a CSV file. */
  | { type: 'skippedRows'; path: string }
  /**
   * Finds out how a data file can be read that its preview failed for, or with `padded`, that has rows of different
   * lengths. Answered with a `FileReading`, or null when no way is known, or none is needed.
   */
  | { type: 'fileReading'; path: string; padded: boolean }
  /**
   * Finds out what of a data file is not in its preview, though that did not fail, or would not come into a table made of
   * it. Answered with a `FileKeeping`, or null where there is nothing to say and nothing to do.
   */
  | { type: 'fileKeeping'; path: string }
  /** Answered with the `FilePreview` of a data file, for one whose own query was not come to. */
  | { type: 'filePreview'; path: string }
  /** Answered with whether there is nothing but blanks in a text file. */
  | { type: 'isBlank'; path: string }
  /** Reads the catalog again and sends it, also when nothing has changed. Refused with why, when it cannot be read. */
  | { type: 'refreshCatalog' }

/** How a data file is read that is not as it is. */
export interface FileReading {
  /** The options its reader is given for it, such as `encoding = 'latin-1'`, in the order they are written. */
  options: string[]
  /** Whether they do for all of the file, and not only for the rows of a preview. */
  whole: boolean
  /** What is selected of it in place of `*`, where columns are turned into what they are in the file. */
  select?: string
  /** The same for the statement that keeps it as a table, where that is another. */
  keptSelect?: string
  /** What there is to know of the rows and values it then has, each a line of a comment. */
  notes?: string[]
}

/** What a data file has that its preview does not show, or that a table made of it would lack. */
export interface FileKeeping {
  /** What there is to know of the preview as it is, each a line of a comment. */
  notes: string[]
  /** What the preview lacks that is in the file, as what comes after its name and a colon. Not where it lacks nothing. */
  lacks?: string
  /** How all of the file is read, or null where that is not known. Not where it is as in the preview. */
  reading?: FileReading | null
}

/** What the first rows of a data file are. Those of one with several columns are only counted: each is an empty list. */
export interface FilePreview {
  columns: string[]
  rows: string[][]
}

/** A trigger that could not be made again in a copy of its database. */
export interface LostTrigger {
  name: string
  /** Its table, with the schema. */
  table: string
  why: string
}

/** What DuckDB leaves out at the start of a CSV file. */
export interface SkippedRows {
  /** How many rows, the one with the names of the columns among them; 0 also where it is a title that is left out. */
  rows: number
  /** Whether what comes after them begins with names for the columns. */
  header: boolean
  /** What there is to know of what is left out rightly, or may be, each a line of a comment. */
  notes?: string[]
}

/** The query a result is of. */
export interface ResultSource {
  sql: string
  /**
   * Set for a query whose own text says that it changes something when it runs, so that saving its result as Parquet
   * will be refused. One that does so through a view or a macro is found out only then.
   */
  changes?: true
  /** The database and schema it ran in. Run anywhere else, it could read other tables of the same name. */
  context: string
  /** The time zone it ran in, where the window could say. Run in another, it could give other instants, dates and hours. */
  timeZone?: string
  /**
   * The temporary tables, views and macros the query window had as the query ran, absent
   * when it had none. DuckDB looks in those first, so one made, replaced or dropped since
   * could change what the query reads. It is the engine's to fill in and read: a source is
   * sent back to it as it came, this field with it.
   */
  temporary?: string
  /**
   * What else the query depended on, which a query window can change without the result
   * changing with it: the values set with SET VARIABLE in its own window (absent when it had
   * none), the settings that change what a query gives, and which database each attached name
   * stood for. Like `temporary`, these are the engine's to fill in and read.
   */
  variables?: string
  settings?: string
  databases?: string
}

export interface ExportResult {
  /** Rows written. */
  rows: number
  /** True when it was cancelled; no file was written. */
  cancelled: boolean
  /** The columns the Parquet file holds as another type than the result had; absent when none. */
  retyped?: { column: string; from: string; to: string }[]
}

export interface AttachResult {
  name: string
  /** The file by its real path, as DuckDB reports it: not the link, short name or mapped folder it may have been opened by. */
  path: string
  readOnly: boolean
  /** True when the file was attached already and nothing was done. */
  alreadyAttached: boolean
}

/** Why a batch was left as it was. */
export interface FormatProblem {
  text: string
  /** Where in the script it is, when DuckDB says. `text` then names that line, after a "LINE" of its own. */
  place?: ScriptPlace
  /** Which batch or lines it is of, where there are several: to go in front of the text. */
  where?: string
}

export interface FormatResult {
  /** The script, with every batch that could be formatted reformatted. */
  sql: string
  /** Why a batch was left as it was, one entry per such batch. */
  problems: FormatProblem[]
}

export type EngineRequest =
  | RunRequest
  /** The page has heard all that was said before `ending`: see there. */
  | { type: 'endingHeard' }
  /**
   * How much memory the results take that each query window still has from an engine that has stopped, said to the next
   * one as the page connects, in the bytes the `rows` said: see `size` there.
   */
  | { type: 'resultsHeld'; tabs: { [tabId: string]: number } }
  /** `pieces` is as in a `RunRequest`. */
  | { type: 'format'; requestId: string; sql: string; pieces?: PieceLine[] }
  | (AdminRequest & { requestId: string })
  | { type: 'cancel'; tabId: string; runId: string }
  | { type: 'closeTab'; tabId: string }

interface RunScoped {
  tabId: string
  runId: string
}

/** Where a query window's connection is, as it last said. */
export interface WindowPlace {
  /** The connection's current database. */
  database: string
  /** That database's file, or null for one without; absent where the engine could not say. */
  file?: string | null
  /** Its current schema; left out where that is main. */
  schema?: string
  /** Its temporary tables and views, which no other window sees; left out when it has none. */
  temporary?: CatalogObject[]
  /** Set when it has run a SET VARIABLE. */
  variables?: true
}

/** What is in the way of a change that failed as another transaction has changed the same rows or table. */
export interface Conflict {
  /** The other query windows that have a transaction open. */
  tabIds: string[]
  /** Whether the change was made in a transaction of the window's own, all of which is then lost. */
  own: boolean
}

export type RunEvent =
  /**
   * `source` is there when the result is of a query that can be run again to write the result to a file. `explained` is
   * set for the plan of an EXPLAIN, which a message has too, as it cannot be read in a grid.
   */
  | (RunScoped & { type: 'resultStart'; resultId: number; columns: ColumnInfo[]; source?: ResultSource; explained?: true })
  /** `size` is about how many bytes of the page's memory they take, which the engine keeps count of over all windows. */
  | (RunScoped & { type: 'rows'; resultId: number; rows: CellValue[][]; size?: number })
  /**
   * `truncated`: the result was cut off, at the row limit or for what `truncatedBy` says. `partial`: it ended before its
   * last row for another reason, which is that the run was cancelled or failed while rows were arriving.
   */
  | (RunScoped & { type: 'resultEnd'; resultId: number; rowCount: number; truncated: boolean; truncatedBy?: 'memory'; partial?: boolean })
  /**
   * `place` is where in the script an error is. Its `text` then names that line, after a "LINE" of its own. Of the count
   * of a statement's rows it is where that statement is, in a script of several, and the text does not name it. Of a
   * cancel it is the statement that was stopped, whose line the text does name.
   *
   * `conflict` is there for an error of a change that another transaction is in the way of: the page says with it which
   * query windows are to end theirs, as only it knows what they are called. `drawn` is set for a text whose lines are
   * a drawing, and are not to be broken.
   *
   * `places` are those of the other statements that the text names by their lines, each as "line 3", in the same order.
   */
  | (RunScoped & { type: 'message'; severity: 'info' | 'error'; text: string; place?: ScriptPlace; places?: ScriptPlace[]; conflict?: Conflict; drawn?: true })
  /**
   * How far DuckDB is with the statement under way, or a save as Parquet, whose id is then the `runId`: only for one
   * that takes long, and only where DuckDB can tell. Null once that is over. `line` is where the statement is in a
   * script of several.
   */
  | (RunScoped & { type: 'progress'; percent: number | null; line?: number })
  /**
   * `number` is which statement of the script the plan is of, from 1. Those without a plan are counted too. `place` is
   * where that statement is, in a script of several.
   */
  | (RunScoped & { type: 'plan'; planId: number; number: number; place?: ScriptPlace; plan: QueryPlan })
  /**
   * The `WindowPlace` is where the tab is once the run is over; a script may have changed it.
   *
   * `transaction` is true when the run left the tab inside a transaction: there is work that is
   * neither committed nor rolled back, and closing the tab or the app will lose it. `transactionFailed`
   * is there when DuckDB has aborted that transaction, so that its changes are lost already.
   *
   * `refused` is there for an estimated plan that was not made, nor begun, as the tab is inside a transaction.
   *
   * `nothing` is there when what was run has no statement in it, and says so. `unplanned` is there when estimated plans
   * were asked for and not every statement has one, though none failed: Messages says why.
   */
  | (RunScoped & WindowPlace & {
      type: 'runEnd'
      status: RunStatus
      elapsedMs: number
      transaction?: boolean
      transactionFailed?: true
      refused?: true
      nothing?: string
      unplanned?: true
    })

export type EngineEvent =
  | RunEvent
  | { type: 'ready'; duckdbVersion: string; database: string }
  /**
   * The query windows that are inside a transaction, said to a page as it connects, also when
   * there are none. A page that was reloaded has the windows it had, and the engine still has
   * their connections and what they left open; the page would otherwise not know until a
   * window's next run ended. Until it has been told, it cannot say which of its windows
   * closing would roll back. `failed` are those of them whose transaction DuckDB has aborted, if any.
   */
  | { type: 'transactions'; tabIds: string[]; failed?: string[] }
  /**
   * Where each query window's connection is, said to a page as it connects. A run
   * that a reload interrupted may have moved its window with USE, and the page before it was
   * the one to be told at the end of that run.
   */
  | { type: 'tabDatabases'; databases: ({ tabId: string } & WindowPlace)[] }
  /**
   * The schema a query window is in once it has been switched to `database`, said after the answer to that. It is the
   * main one, but for a window that was in the database already, or is back in it. Left out where it is main.
   */
  | { type: 'tabSchema'; tabId: string; database: string; schema?: string }
  /** The columns of the files the last run of a query window read, some time after the end of that run. */
  | { type: 'fileColumns'; tabId: string; files: FileColumns }
  /**
   * `stopped` is set for an engine that had started, and took what was only in it along. `restarted` is set besides where
   * the user had it ended, and the next one is on its way.
   */
  | { type: 'fatal'; text: string; stopped?: true; restarted?: true }
  /**
   * The engine is about to end, as DuckDB cannot go on. Answered with `endingHeard`, by which the engine knows that all
   * it said before, as which statement did it, has arrived.
   */
  | { type: 'ending' }
  | { type: 'catalog'; catalog: CatalogDatabase[] }
  /** The catalog could not be read, so the page has an old one. The next `catalog` says that it can be again. */
  | { type: 'catalogFailed'; text: string }
  | ({ type: 'formatted'; requestId: string } & FormatResult)
  | ({ type: 'vocabulary' } & Vocabulary)
  | { type: 'reply'; requestId: string; ok: true; value: unknown }
  /**
   * `untouched` is set where the request was turned down before it changed anything: a reopen
   * refused before its database's file was closed, say. Without it, a failed request may have
   * changed something on its way, and the page asks the catalog what is left. `transactions` are the
   * query windows whose open transactions are why, which the page has the names of.
   */
  | { type: 'reply'; requestId: string; ok: false; error: string; untouched?: true; transactions?: string[] }

/** How a script file is stored. The ones with a mark at the start of the file are kept that way. */
export type TextEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be'

const ENCODINGS: readonly TextEncoding[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be']

export function isTextEncoding(value: unknown): value is TextEncoding {
  return ENCODINGS.includes(value as TextEncoding)
}

/**
 * How a file looked when it was last read or written: when it was last changed
 * and how long it is. A file that no longer looks like this has been changed by
 * another program.
 */
export interface FileStamp {
  mtimeMs: number
  size: number
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** How the text of a script's file was lost: the file is gone although its folder is there, or another program has emptied it. */
export type LostFile = 'gone' | 'emptied'

/** A value from another process, or one that was kept, is a stamp only if it has both numbers. */
export function isFileStamp(value: unknown): value is FileStamp {
  const stamp = value as Partial<FileStamp> | null
  return typeof stamp === 'object' && stamp !== null && Number.isFinite(stamp.mtimeMs) && Number.isFinite(stamp.size)
}

export interface TextFile {
  text: string
  /** The encoding to save it in again. */
  encoding: TextEncoding
  /** True when the file was in an old one-byte encoding, and saving will make it UTF-8. */
  converted: boolean
  /** The file as it was when this was read. */
  stamp: FileStamp
  /**
   * The file's real name, as the main process reads it: a script reached
   * through a link, a mapped drive or a short name is known by one path.
   * Missing only where something other than the main process answers.
   */
  path?: string
}

/**
 * What became of a save: the file as it is now; nothing written because another
 * program changed the file; or a write that failed part-way and could not be
 * undone either, which may have left the file holding only part of the text.
 * Then `incomplete` says why the write failed, and `stamp` is how the file looks
 * now, where it could be looked at.
 */
export type WriteOutcome =
  | { written: true; stamp: FileStamp }
  | { written: false; incomplete?: undefined }
  | { written: false; incomplete: string; stamp?: FileStamp }

export type AppCommand =
  | 'execute'
  /** What F5 does: executes, or refreshes Object Explorer while the keyboard is in that. */
  | 'executeOrRefresh'
  | 'executeStatement'
  | 'cancel'
  | 'newQuery'
  | 'closeQuery'
  | 'reopenQuery'
  | 'nextQuery'
  | 'previousQuery'
  | 'toggleResults'
  | 'toggleWordWrap'
  | 'largerText'
  | 'smallerText'
  | 'normalText'
  | 'format'
  | 'openDatabase'
  | 'openDatabaseReadOnly'
  | 'newDatabase'
  | 'saveResults'
  | 'openFile'
  | 'saveFile'
  | 'saveFileAs'
  | 'saveAll'
  | 'chooseDatabase'
  | 'clearRecent'
  | 'estimatedPlan'
  | 'toggleActualPlan'
  | 'selectAll'
  | 'undo'
  | 'redo'
  | 'delete'
  | 'find'
  | 'replace'
  | 'goToLine'
  | 'toggleComment'
  | 'upperCase'
  | 'lowerCase'
  | 'toggleTabFocus'
  | 'nextPane'
  | 'previousPane'
  | 'showShortcuts'

/**
 * Why the engine was ended at once: DuckDB met an error after which it runs nothing more, or the user had it ended for a
 * query that did not stop.
 */
export type EngineEnd = 'invalidated' | 'asked'

/** The window's colours. The page reads which is on from `prefers-color-scheme`. */
export type Theme = 'light' | 'dark'

/**
 * What to do with a query window that would lose something by being closed: close it all the same, commit its
 * transaction and then close it, or leave it open.
 */
export type CloseAnswer = 'close' | 'commit' | 'cancel'

/** Which of the results of a run one is, from 1, and of how many, which is not known while the run goes on. */
export interface ResultNumber {
  number: number
  count?: number
}

/** What the items of the Help menu open outside the window. */
export type HelpPage = 'documentation' | 'comingFromSqlServer' | 'reportProblem' | 'logFolder' | 'downloads'

/** Exposed on `window.queryWorkshop` by the preload script. */
export interface QueryWorkshopApi {
  platform: string
  /** Where a file dropped on the window is on disk, or '' if it is not a file on disk. */
  pathForFile(file: File): string
  /** Shows a file dialog. Resolves to the chosen path, or null if the user cancelled. */
  chooseDatabase(mode: 'open' | 'create'): Promise<string | null>
  /** Asks for the new file to save the in-memory database `name` in. Resolves to null if there is none to save it in. */
  chooseMemoryFile(name: string): Promise<string | null>
  /** Shows the Open dialog. Resolves to the files picked; none if the user cancelled. */
  chooseFiles(): Promise<string[]>
  /** Shows the Save As dialog for a script. Resolves to null if the user cancelled. */
  chooseSavePath(suggestedName: string): Promise<string | null>
  readTextFile(path: string): Promise<TextFile>
  /** How the file looks now, or null if it is not there or cannot be looked at. */
  fileStamp(path: string): Promise<FileStamp | null>
  /**
   * Replaces the file's contents. With `expected`, the file is only written if
   * it still looks as it did then; if another program has changed it since,
   * nothing is written and the answer says so. Without it, the file is written
   * whatever it holds. A file that is there already is written in place; a
   * write that fails part-way puts back what it held, and if it cannot, the
   * answer says the file is incomplete.
   */
  writeTextFile(path: string, text: string, encoding: TextEncoding, expected?: FileStamp): Promise<WriteOutcome>
  /**
   * Asks whether to save over a file that another program has changed, or to take what the file holds now instead.
   * `unfinished` says that a save of this app's that did not finish wrote to it since it was
   * last known, which may be the change, and the question then tells that.
   */
  confirmOverwrite(name: string, unfinished?: boolean): Promise<'overwrite' | 'reload' | 'cancel'>
  /**
   * Asks whether to save a script's changes before its window closes. `incomplete` says that
   * an earlier save left the file incomplete, and `lost` that what was in it is no longer there, which the question then tells.
   */
  confirmSave(name: string, incomplete?: boolean, lost?: LostFile): Promise<'save' | 'discard' | 'cancel'>
  /**
   * Asks whether to close a query window although closing it loses what `warnings` say. With `mayCommit`, what it
   * would lose is an open transaction, and committing that first is one of the answers.
   */
  confirmClose(name: string, warnings: string[], mayCommit?: boolean): Promise<CloseAnswer>
  /** Asks whether to detach a database in memory, although its `tables` tables are gone then. */
  confirmDetach(name: string, tables: number): Promise<boolean>
  /** Asks whether to restart the database engine to end a query that does not stop, with what `warnings` say is lost. */
  confirmRestartEngine(warnings: string[]): Promise<boolean>
  /** Ends the engine at once, whatever it is doing. `onEngineExited` tells when it is gone. */
  restartEngine(): void
  /** Tells the main process whether Query > Include Actual Execution Plan is ticked. */
  setActualPlan(on: boolean): void
  /** Tells the main process whether Tab moves out of the editor, for the tick in the View menu. */
  setTabMovesFocus(on: boolean): void
  /** Tells the main process whether the editor wraps long lines, for the tick in the View menu. */
  setWordWrap(on: boolean): void
  /** Tells whether a screen reader or the like is in use: at once, and each time that changes. Returns a function that ends it. */
  onScreenReader(callback: (on: boolean) => void): () => void
  /** Makes all of the window larger or smaller, or its normal size, as the View menu does. */
  zoomWindow(way: 'in' | 'out' | 'reset'): void
  /** Opens what the item of the Help menu does, in the browser or the system's file manager. */
  openHelp(page: HelpPage): void
  /** Switches the window to light or dark, and keeps it for the next start. */
  setTheme(theme: Theme): void
  /** Tells the main process what File > Open Recent should list, most recent first. */
  setRecentFiles(paths: string[]): void
  /**
   * Called when a file is picked from File > Open Recent, with `launched` false, and when the
   * app is given a file to open, on its command line, through "Open with" or from the Finder,
   * with `launched` true. Returns a function that removes the listener.
   */
  onOpenRecent(callback: (path: string, launched: boolean) => void): () => void
  /**
   * True when the file is gone although its folder is there. False for a file
   * that cannot be looked at right now, such as one on a drive that is not connected.
   */
  fileIsGone(path: string): Promise<boolean>
  /** Whether nothing is found at a path, also where its folder is not there either or cannot be reached. */
  fileIsMissing(path: string): Promise<boolean>
  /** Shows a file in its folder, in the system's file manager. Fails, saying why, when the folder cannot be shown. */
  showInFolder(path: string): Promise<void>
  /** Says that query text, or the list of the query windows, has been stored, which is then sent to disk soon. */
  storageChanged(): void
  /** Puts text on the clipboard. `onCopyProblem` tells when that could not be done. */
  copyText(text: string): void
  /**
   * Calls `callback` with the reason when text could not be put on the clipboard, and with null once that has been done
   * after all. Returns a function that stops it.
   */
  onCopyProblem(callback: (why: string | null) => void): () => void
  /**
   * Asks where to save results and opens that file for writing. Resolves to
   * null if the user cancelled. The file appears under its name only once
   * `endExport(id, true)` has succeeded. For a Parquet file nothing is opened
   * and `id` is null, because the engine writes it, under the name `part`
   * until it is complete. `which` is the result to be saved where there are
   * several, for the dialog to say.
   */
  startExport(suggestedName: string, which?: ResultNumber): Promise<{ id: number | null; path: string; part?: string } | null>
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
  /**
   * `why` is how the engine's process ended, in a few words, such as `exit code 3221225477`, and `cause` is there where
   * it was ended for one.
   */
  onEngineExited(callback: (why: string, cause?: EngineEnd) => void): void
  /**
   * Sets what answers the main process when it asks, before the window closes,
   * what closing would lose. While the page has not yet heard from the engine
   * which of its query windows are inside a transaction, the answer says so,
   * and the engine is asked for those.
   */
  onCloseRequested(report: () => CloseRisks): void
}

/** `window.postMessage` marker the preload uses to hand the engine port to the page. */
export const ENGINE_PORT_MESSAGE = 'queryworkshop:engine-port'

/**
 * What the main process sends the engine process to ask it to close its
 * databases and end, and what the engine answers once every file is written
 * and released. These go between the two processes themselves, not through
 * the page's port: the app must be able to quit without the page.
 */
export const ENGINE_SHUTDOWN = 'shutdown'
export const ENGINE_SHUTDOWN_DONE = 'shutdownDone'
/**
 * What the engine says while it shuts down, before and after each step and every second
 * while a step goes on: writing a large database out of its .wal file can take minutes,
 * and an engine that is still at it must not be killed as one that has stopped answering.
 */
export const ENGINE_SHUTDOWN_PROGRESS = 'shutdownProgress'

/**
 * What the engine tells the main process once DuckDB has met an error after which it answers nothing more, and the page
 * has heard what led to it: the process is of no more use, and is ended for the next one to be started in its place.
 */
export const ENGINE_INVALIDATED = 'invalidated'

/**
 * The variable of its environment that gives the engine another limit, in bytes, for the memory that all results may
 * take, for the tests. Taken out of the environment of an installed app: see `engineForkOptions`.
 */
export const RESULT_MEMORY_VARIABLE = 'QUERY_WORKSHOP_RESULT_MEMORY'

/**
 * What the main process sends the engine process, with an `id`, to ask what closing
 * would lose when the page cannot say, as after it crashed or while it is loading
 * again: the engine keeps the query windows' connections through both. The engine
 * answers with the same `id` and the counts of a `CloseRisks`. Sent with `quick`, it
 * asks only what the engine can say at once, without asking any query window whether
 * it is in a transaction: the main process asks that way every time, for the database
 * files being opened or closed and the tables of the databases in memory, which only the
 * engine knows of.
 */
export const ENGINE_CLOSE_RISKS = 'closeRisks'
export const ENGINE_CLOSE_RISKS_ANSWER = 'closeRisksAnswer'

/**
 * The variable of its environment that gives the engine the mark it puts before each failure it writes
 * to its stderr for the log, as it has had what the user works with taken out. DuckDB prints to the same
 * stream when asked to, the SQL and the names of tables and columns among it, so the log has only lines
 * that begin with this mark. It is new for each engine process, and nothing but that process knows it:
 * a mark that never changed could be in a name the user gave, and DuckDB would print it.
 */
export const ENGINE_LOG_MARK_VARIABLE = 'QUERY_WORKSHOP_ENGINE_LOG_MARK'
