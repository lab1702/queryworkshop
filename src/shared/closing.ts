/**
 * What closing the app would lose, as the page reports it to the main process,
 * and the words the main process puts to the user about it.
 */

/** How many tables a database in memory has. */
export interface MemoryTables {
  database: string
  tables: number
}

export interface CloseRisks {
  /** Query windows that are running a query. */
  running: number
  /** Results that are being saved to a file. */
  exporting: number
  /** Query windows with an open transaction. */
  transactions: number
  /** The names of the query windows whose changes could not be kept for the next launch. */
  unsaved: string[]
  /**
   * The names of the windows that the first three count. Only the page knows them: there are none where the engine
   * had to say, and fewer than are counted where it knows of more. Absent when there are none.
   */
  names?: { running?: string[]; exporting?: string[]; transactions?: string[] }
  /**
   * Database files being opened or closed, by Open Database, Detach or a switch between
   * read-only and read-write. DuckDB cannot be stopped in the middle of one, so quitting
   * waits for it, and opening a database whose .wal file is large can take minutes. Only
   * the engine knows of them; absent when there are none.
   */
  databases?: number
  /**
   * The databases in memory that have tables, which go with the app. Not one of which all has been
   * copied to a database file since it last changed. Only the engine knows; absent when none.
   */
  memoryTables?: MemoryTables[]
  /**
   * Set by a page that has not yet heard from the engine which of its query windows are inside
   * a transaction, as just after a reload: its count of them leaves out those the engine kept
   * from the page before it. The rest it can say, and the engine is asked for the transactions.
   * Still set when the engine did not answer either: then they are not known at all.
   */
  transactionsUnknown?: true
}

export const NO_RISKS: CloseRisks = { running: 0, exporting: 0, transactions: 0, unsaved: [] }

/** The most titles the question names; a question must stay short enough to read. */
const NAMED_TITLES = 5

/** Those of a list that are text; none where it is not a list. */
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : [])

/** The names in an answer, without the lists that have none; undefined when no list has any. */
function readNames(value: unknown): CloseRisks['names'] {
  if (typeof value !== 'object' || value === null) return undefined
  const lists = (['running', 'exporting', 'transactions'] as const).flatMap((key) => {
    const names = texts((value as { [key: string]: unknown })[key])
    return names.length > 0 ? [[key, names] as const] : []
  })
  return lists.length > 0 ? Object.fromEntries(lists) : undefined
}

/**
 * Reads the page's or the engine's answer. Anything that is not an answer counts
 * as nothing at risk: one that cannot say must not keep the window open. A page
 * that answers null is not read with this: see isCloseAnswer.
 */
export function readCloseRisks(value: unknown): CloseRisks {
  if (typeof value !== 'object' || value === null) return NO_RISKS
  const answer = value as { [key: string]: unknown }
  const count = (field: unknown): number =>
    typeof field === 'number' && Number.isFinite(field) && field > 0 ? Math.floor(field) : 0
  const databases = count(answer.databases)
  const memoryTables = (Array.isArray(answer.memoryTables) ? answer.memoryTables : []).flatMap((entry: unknown): MemoryTables[] => {
    if (typeof entry !== 'object' || entry === null) return []
    const { database, tables } = entry as { [key: string]: unknown }
    return typeof database === 'string' && count(tables) > 0 ? [{ database, tables: count(tables) }] : []
  })
  const names = readNames(answer.names)
  return {
    running: count(answer.running),
    exporting: count(answer.exporting),
    transactions: count(answer.transactions),
    unsaved: texts(answer.unsaved),
    ...(names ? { names } : {}),
    ...(databases > 0 ? { databases } : {}),
    ...(memoryTables.length > 0 ? { memoryTables } : {}),
    ...(answer.transactionsUnknown === true ? { transactionsUnknown: true } : {})
  }
}

/**
 * Adds to an answer the database files the engine says are being opened or closed. Only the
 * engine knows of them, so it is asked every time, also when the page could say the rest; an
 * engine that did not answer, or is not running, adds nothing.
 */
export function withDatabases(risks: CloseRisks, databases: number): CloseRisks {
  const most = Math.max(risks.databases ?? 0, databases)
  return most > 0 ? { ...risks, databases: most } : risks
}

/**
 * True when the page gave an answer at all. Its preload answers null until the
 * page has set up its own answer, as it has not while it starts: that says
 * nothing about what is at risk, and the engine is asked instead. A page that
 * has not yet heard from the engine which of its query windows are inside a
 * transaction does answer, with what it knows: see withEngineRisks.
 */
export function isCloseAnswer(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * Puts the engine's answer into the page's, for a page that could not count the transactions.
 * The names of windows are the page's alone, and so is whose changes were not kept. The engine counts the
 * transactions, and the runs and Parquet saves, also those it still has from the page before
 * this one; the page may know of a run or a save the engine has not been sent yet. Each count is
 * the larger of the two, as one counts the same windows as the other: better a window warned of
 * twice than one left out. Where the engine did not answer, the page's answer stays as it was,
 * and still says that the transactions are not known.
 */
export function withEngineRisks(page: CloseRisks, engine: CloseRisks | null): CloseRisks {
  if (!page.transactionsUnknown || engine === null) return page
  return withDatabases(
    {
      running: Math.max(page.running, engine.running),
      exporting: Math.max(page.exporting, engine.exporting),
      transactions: Math.max(page.transactions, engine.transactions),
      unsaved: page.unsaved,
      ...(page.names ? { names: page.names } : {})
    },
    Math.max(page.databases ?? 0, engine.databases ?? 0)
  )
}

/**
 * What closing would lose as the engine sees it, for when the page cannot say:
 * the query windows running something, those saving results as Parquet, and those
 * of the rest that are inside a transaction. One that is running or saving cannot be
 * asked until it is done, and is already counted (a Parquet save is refused in a
 * transaction anyway). Nothing that is the page's own is known here.
 */
export async function engineCloseRisks(
  tabIds: readonly string[],
  running: ReadonlySet<string>,
  inTransaction: (tabId: string) => Promise<boolean>,
  exporting: ReadonlySet<string> = new Set()
): Promise<CloseRisks> {
  const asked = await Promise.all(
    tabIds
      .filter((tabId) => !running.has(tabId) && !exporting.has(tabId))
      .map((tabId) => inTransaction(tabId).catch(() => false))
  )
  return { running: running.size, exporting: exporting.size, transactions: asked.filter(Boolean).length, unsaved: [] }
}

/** Said of results that are being saved, whether the app or their query window is closed. */
export const EXPORT_WARNING = 'Results are being saved to a file. The file will not be written.'

const tablesWord = (tables: number): string => (tables === 1 ? '1 table' : `${tables.toLocaleString('en-US')} tables`)

/** What is said of the tables in memory, and how to keep them. */
function memoryWarning(memory: MemoryTables[]): string {
  // The question has a line for each thing, which a line break in a name would break up.
  const named = memory.map(({ database, tables }) => ({ name: database.replace(/[\r\n]+/g, ' '), tables }))
  if (named.length === 1) {
    const [{ name, tables }] = named
    const what = name === 'memory' ? 'The memory database' : `The database "${name}" is only in memory. It`
    return (
      `${what} has ${tablesWord(tables)}, which ${tables === 1 ? 'is' : 'are'} lost when Query Workshop closes. ` +
      `To keep ${tables === 1 ? 'it' : 'them'}, right-click ${name} in Object Explorer and choose Save to Database File.`
    )
  }
  const listed = named.slice(0, NAMED_TITLES).map(({ name, tables }) => `${name} (${tablesWord(tables)})`)
  const last = named.length > NAMED_TITLES ? `${named.length - NAMED_TITLES} more` : listed.pop()
  return (
    `${named.length} databases are only in memory, and their tables are lost when Query Workshop closes: ${listed.join(', ')} and ${last}. ` +
    'To keep them, right-click each database in Object Explorer and choose Save to Database File.'
  )
}

/** The first names of `count` windows, and how many more there are: "a.sql, b.sql and 2 more". */
function listed(names: string[], count = names.length): string {
  // As in `memoryWarning`: a name that has a line break in it is still on one line.
  const shown = names.slice(0, NAMED_TITLES).map((name) => name.replace(/[\r\n]+/g, ' '))
  return shown.join(', ') + (count > shown.length ? ` and ${count - shown.length} more` : '')
}

/** One line for each thing closing would lose; none when nothing is at risk. */
export function closeWarnings(risks: CloseRisks): string[] {
  const lines: string[] = []
  /** What follows on what is said of the windows: which they are, where the page could say. */
  const which = (key: 'running' | 'exporting' | 'transactions'): string => {
    const names = risks.names?.[key]
    return names?.length ? `: ${listed(names, risks[key])}` : ''
  }
  if (risks.running > 0) {
    lines.push(
      risks.running === 1
        ? `1 query window is running a query${which('running')}. It will be cancelled.`
        : `${risks.running} query windows are running a query${which('running')}. The queries will be cancelled.`
    )
  }
  if (risks.exporting > 0) lines.push(EXPORT_WARNING.replace('.', () => `${which('exporting')}.`))
  const databases = risks.databases ?? 0
  if (databases > 0) {
    lines.push(
      `${databases === 1 ? 'A database file is' : `${databases} database files are`} being opened or closed. ` +
        'Query Workshop cannot stop that part-way, so it finishes it before it quits, which can take a while.'
    )
  }
  if (risks.transactions > 0) {
    lines.push(
      risks.transactions === 1
        ? `1 query window has an open transaction${which('transactions')}. It will be rolled back.`
        : `${risks.transactions} query windows have open transactions${which('transactions')}. They will be rolled back.`
    )
  }
  if (risks.memoryTables?.length) lines.push(memoryWarning(risks.memoryTables))
  if (risks.unsaved.length > 0) {
    lines.push(`Changes that are too large to keep between sessions will be lost: ${listed(risks.unsaved)}. Save them to a file first.`)
  }
  return lines
}
