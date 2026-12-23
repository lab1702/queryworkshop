/**
 * Completion typed word by word through statements DuckDB runs, of every shape its grammar has. At each word the
 * cursor is put where the word starts and the word is typed a letter at a time, with the rest of the statement after
 * it as when it is edited, and with nothing after it as when it is written for the first time.
 *
 * Two things must hold. Where the word is an alias or a name the user makes up, Down then Enter in the list that opened
 * by itself starts a new line and does not put a suggestion in place of the name. Anywhere else the list that opens by
 * itself still has the word: the keyword, function, table or column the statement goes on with. Where the word is one
 * of the user's tables, Tab writes it, as the first suggestion, whatever keyword starts with the same letters. Where
 * the word is a keyword, Tab writes no other table function, whose call would stand where the statement has the keyword.
 *
 * Besides, the aliases of the SELECT list that are offered in its later clauses are names DuckDB gives its columns.
 *
 * In the statements `@` marks an alias or a name being made up, and `~` a name no list can know, such as the parameter
 * of a lambda after its arrow. `DIR` is a folder of the test's own.
 *
 * The statements are in the files named completionEveryWord*.test.ts, about as long to run as each other: files run at
 * the same time, and the tests of one do not.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../../src/engine/session'
import { complete, enterTakes, offeredUnasked } from '../../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../../src/shared/completion'
import type { RunEvent } from '../../src/shared/protocol'
import { errors, inSession } from './engineSession'

/** The tables and views the statements read, of which Tab is to write the one being named. */
const TABLES = new Set(['orders', 'customers', 'prices', 'sales', 'monthly', 'items', 'lineitem', 'flights'])

interface Opened {
  /** A folder of the test's own, with forward slashes. */
  dir: string
  context: CompletionContext
  /** The names of the keywords. */
  keywords: ReadonlySet<string>
}

/** Opens a database with the tables the statements read, for the file this is called in, and closes it after its tests. */
export function overStatementTables(): {
  run: (sql: string, tabId: string) => Promise<RunEvent[]>
  /** What there is once the tests run. */
  opened: () => Opened
} {
  let dir: string
  let session: EngineSession
  let opened: Opened
  const { run } = inSession(() => session)

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'qw-every-word-')).replaceAll('\\', '/')
    session = await EngineSession.open(':memory:')
    const setup = `
    create table orders(id integer, customer_id integer, total decimal(9,2), ts timestamp, tags varchar[], info struct(a integer, b varchar));
    create table customers(id integer, name varchar, city varchar);
    create table prices(ts timestamp, price double);
    create table sales(region varchar, year integer, amount integer);
    create table monthly(region varchar, jan integer, feb integer);
    create table items(id integer primary key, qty integer);
    create table lineitem(id integer, qty integer);
    create table flights(id integer, origin varchar);
    copy customers to '${dir}/c.csv' (header);
    copy (select id, name from customers) to '${dir}/n.csv'
  `
    expect(errors(await run(setup, 'setup'))).toEqual([])
    const context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
    opened = { dir, context, keywords: new Set(context.vocabulary.keywords.map(({ name }) => name)) }
  })

  afterAll(() => {
    session.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return { run, opened: () => opened }
}

interface Word {
  text: string
  start: number
  /** An alias or a name the user makes up; a name no list can know; or one the list should have. */
  kind: 'made' | 'unknown' | 'wanted'
  /**
   * Whether it names one of the user's tables, and not as a part of a longer name such as orders.id, nor right after
   * an open bracket, where a query can start as well, and an expression's list is offered.
   */
  table: boolean
}

/** The statement without its marks, and its words with what each is. Words in strings and numbers are none. */
function wordsOf(statement: string, dir: string): { sql: string; words: Word[] } {
  const marked = statement.replaceAll('DIR', dir)
  let sql = ''
  const words: Word[] = []
  let i = 0
  while (i < marked.length) {
    const ch = marked[i]
    if (ch === "'" || ch === '"') {
      const close = marked.indexOf(ch, i + 1)
      sql += marked.slice(i, close + 1)
      i = close + 1
    } else if (/\d/.test(ch)) {
      const number = /^[\d.]+/.exec(marked.slice(i))![0]
      sql += number
      i += number.length
    } else if (/[@~A-Za-z_]/.test(ch)) {
      const kind = ch === '@' ? 'made' : ch === '~' ? 'unknown' : 'wanted'
      if (kind !== 'wanted') i++
      const text = /^\w+/.exec(marked.slice(i))![0]
      const table = kind === 'wanted' && TABLES.has(text) && !/[.(]\s*$/.test(sql) && marked[i + text.length] !== '.'
      words.push({ text, start: sql.length, kind, table })
      sql += text
      i += text.length
    } else {
      sql += ch
      i++
    }
  }
  return { sql, words }
}

/**
 * Whether Monaco keeps `item` in the list when `typed` has been typed, near enough: the first letter starts the label
 * or a part of it after `_` or `.`, and the others come after it in order.
 */
export function kept(item: CompletionItem, typed: string): boolean {
  if (typed === '') return false
  const label = item.label.toLowerCase()
  const letters = typed.toLowerCase()
  for (let start = label.indexOf(letters[0]); start !== -1; start = label.indexOf(letters[0], start + 1)) {
    if (start > 0 && !'_.'.includes(label[start - 1])) continue
    let at = start + 1
    for (let i = 1; i < letters.length && at !== 0; i++) at = label.indexOf(letters[i], at) + 1
    if (at !== 0) return true
  }
  return false
}

/**
 * The suggestion Tab writes from the list `shown` when `typed` has been typed: the first, as Monaco sorts what it keeps.
 * Those that start with what is typed match it best and come first, then the order completion asks for: by the rank and
 * label it gives Monaco to sort by. Undefined when the list keeps nothing.
 */
export function tabTakes(shown: CompletionItem[], typed: string): CompletionItem | undefined {
  const start = typed.toLowerCase()
  let first: { item: CompletionItem; order: string } | undefined
  for (const item of shown) {
    if (!kept(item, typed)) continue
    const label = item.label.toLowerCase()
    const order = `${label.startsWith(start) ? 0 : 1}${item.rank}${label}`
    if (first === undefined || order < first.order) first = { item, order }
  }
  return first?.item
}

/**
 * Types `word` a letter at a time into `before` + `after`, as the editor would ask for suggestions: when no list is
 * open, or the one that is has nothing left for what is typed. Gives what goes wrong, if anything.
 */
function typeWord(before: string, after: string, word: Word, { context, keywords }: Opened): string | null {
  const lower = word.text.toLowerCase()
  const keyword = word.kind === 'wanted' && keywords.has(lower)
  let shown: CompletionItem[] | null = null
  for (let k = 1; k <= word.text.length; k++) {
    const typedSoFar = word.text.slice(0, k)
    const text = before + typedSoFar + after
    const offset = before.length + k
    const result = complete(text, offset, context)
    const typed = text.slice(result.from, offset)
    const unasked = offeredUnasked(result, typed)
    if (shown === null || !shown.some((item) => kept(item, typed))) {
      shown = unasked.some((item) => kept(item, typed)) ? unasked : null
    }
    if (shown === null) continue
    if (word.kind === 'made' && enterTakes({ ...result, items: shown }, typed)) {
      return `Enter takes a suggestion at the new name ${typedSoFar}|`
    }
    if (!word.table && !keyword) continue
    const taken = tabTakes(shown, typed)
    if (word.table && taken?.insertText.toLowerCase() !== word.text) {
      return `Tab writes ${taken?.insertText ?? null} for the table ${word.text} at ${typedSoFar}|`
    }
    if (keyword && taken?.detail?.endsWith('table function') && taken.label.toLowerCase() !== lower) {
      return `Tab writes the table function ${taken.insertText} for the keyword ${word.text} at ${typedSoFar}|`
    }
  }
  if (word.kind !== 'wanted') return null
  if (shown === null) return `no list for ${word.text}`
  if (!shown.some((item) => item.label.toLowerCase() === lower || item.insertText.toLowerCase() === lower)) {
    return `the list lacks ${word.text}`
  }
  return null
}

/** Makes the tests of each of the statements, for the file this is called in. */
export function everyWordOf(statements: string[]): void {
  const { run, opened } = overStatementTables()

  // Each statement is run once, for the first of its tests that asks what DuckDB says of it.
  const runs = new Map<string, Promise<RunEvent[]>>()
  const ranEvents = (sql: string): Promise<RunEvent[]> => {
    const ran = runs.get(sql) ?? run(`begin; ${sql}`, 'check').finally(() => run('rollback', 'check'))
    runs.set(sql, ran)
    return ran
  }

  // What typing a word gives follows from the text around it and the word alone, and many statements start the same.
  const typings = new Map<string, string | null>()
  const typing = (before: string, after: string, word: Word): string | null => {
    const key = JSON.stringify([before, after, word.text, word.kind, word.table])
    let problem = typings.get(key)
    if (problem === undefined) typings.set(key, (problem = typeWord(before, after, word, opened())))
    return problem
  }

  describe.each(statements)('%s', (marked) => {
    it('is one DuckDB runs', async () => {
      const { sql } = wordsOf(marked, opened().dir)
      expect(errors(await ranEvents(sql))).toEqual([])
    })

    it('takes nothing at a name being made, and offers every other word as it is typed', () => {
      const { sql, words } = wordsOf(marked, opened().dir)
      const problems: string[] = []
      for (const word of words) {
        if (word.kind === 'unknown') continue
        const end = word.start + word.text.length
        const before = sql.slice(0, word.start)
        // Edited, with the rest of the statement after it, and written for the first time, with nothing after it.
        const edited = typing(before, sql.slice(end), word)
        if (edited) problems.push(`${edited}, in ${before}|${sql.slice(end)}`)
        // Before the rest is written, its tables, their columns and the names it defines are not known yet: only
        // keywords are looked for then.
        const keyword = !before.endsWith('.') && opened().keywords.has(word.text.toLowerCase())
        const written = word.kind === 'made' || word.table || keyword ? typing(before, '', word) : null
        if (written) problems.push(`${written}, in ${before}|`)
      }
      expect(problems).toEqual([])
    })

    it('offers as aliases of its SELECT list only the names DuckDB gives the columns', async () => {
      const { sql, words } = wordsOf(marked, opened().dir)
      if (!/^(select|from|with)\b/.test(sql)) return
      const events = await ranEvents(sql)
      const names = events.flatMap((event) => (event.type === 'resultStart' ? event.columns.map(({ name }) => name.toLowerCase()) : []))
      // At each word of the statement outside brackets, where the query's own select list is the one in scope, and in an
      // ORDER BY after its end.
      const places = words.filter(({ start }) => depthAt(sql, start) === 0).map(({ start }) => [sql, start] as const)
      places.push([`${sql} order by `, sql.length + 10])
      const offered = places.flatMap(([text, offset]) =>
        complete(text, offset, opened().context)
          .items.filter(({ detail }) => detail === 'alias in SELECT')
          .map(({ label }) => label)
      )
      expect([...new Set(offered)].filter((alias) => !names.includes(alias.toLowerCase()))).toEqual([])
    })
  })
}

/** How many brackets are open at `offset` in `sql`, those in strings not counted. */
function depthAt(sql: string, offset: number): number {
  let depth = 0
  let quote: string | null = null
  for (const ch of sql.slice(0, offset)) {
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth--
  }
  return depth
}
