/**
 * An UPDATE or DELETE that names its table again in FROM, or USING, as SQL Server has it: `UPDATE o SET ... FROM orders o`.
 * There it is the same table. DuckDB takes it for a second copy, which the rows that are changed have nothing to do with
 * unless the WHERE ties the two together.
 */
import { sameName, unquotedName } from '../shared/names'
import { scanSql } from '../shared/tokens'
import { isName } from './hintTokens'

/** A table as a statement names it: `path` with its schema and database, `called` what the rest of the statement calls it. */
interface Named {
  path: string[]
  called: string
  /** The name as it is written. */
  written: string
  /** The tokens it is written in, from its first on up to `end`. */
  start: number
  end: number
}

interface Read {
  tokens: string[]
  /** Where in the text each token begins. */
  starts: number[]
}

/** The words that can come after the name of a table and are no other name for it. */
const NO_ALIAS = new Set(
  ('set from using where on join inner left right full outer cross natural lateral asof semi anti positional returning when then ' +
    'tablesample order group having limit union except intersect window qualify with output values select default').split(' ')
)
const JOINS = new Set([',', 'join'])
const ENDS = new Set(['where', 'returning', ';', 'when'])

/** The table named at `start`, with the other name it is given if any; null where no table is. */
function namedAt(text: string, { tokens, starts }: Read, start: number): Named | null {
  if (!isName(tokens[start]) || NO_ALIAS.has(tokens[start])) return null
  const name = (index: number): string => unquotedName(text.slice(starts[index], starts[index] + tokens[index].length))
  const path = [name(start)]
  let end = start + 1
  while (tokens[end] === '.' && isName(tokens[end + 1])) {
    path.push(name(end + 1))
    end += 2
  }
  if (tokens[end] === '(') return null
  const written = text.slice(starts[start], starts[end - 1] + tokens[end - 1].length)
  const alias = tokens[end] === 'as' ? end + 1 : end
  if (!isName(tokens[alias]) || NO_ALIAS.has(tokens[alias])) return { path, written, called: path.at(-1)!, start, end }
  return { path, written, called: name(alias), start, end: alias + 1 }
}

interface ChangedTable {
  verb: 'update' | 'delete'
  /** What the statement says it changes. */
  target: Named
  /** What it takes from, but for queries in brackets and functions. */
  sources: Named[]
  /** Whether it takes from anything else beside one table. */
  more: boolean
  /** The index of the token its FROM, or USING, begins with. */
  from: number
}

/**
 * What an UPDATE or DELETE changes and what it takes from; null for any other statement, and one without a second list
 * of tables. Also as SQL Server has a DELETE, with no FROM before what it changes.
 */
function changedTable(text: string, read: Read): ChangedTable | null {
  const { tokens } = read
  let depth = 0
  let verb = -1
  for (let index = 0; index < tokens.length && verb === -1; index++) {
    if (tokens[index] === '(') depth++
    else if (tokens[index] === ')') depth--
    // At the start, or after what a WITH has in front of it.
    else if (depth === 0 && (tokens[index] === 'update' || tokens[index] === 'delete') && (index === 0 || (tokens[0] === 'with' && tokens[index - 1] === ')'))) verb = index
  }
  if (verb === -1) return null
  const isUpdate = tokens[verb] === 'update'
  const target = namedAt(text, read, !isUpdate && tokens[verb + 1] === 'from' ? verb + 2 : verb + 1)
  if (!target || (isUpdate && tokens[target.end] !== 'set')) return null
  let from = -1
  let count = 0
  const sources: Named[] = []
  depth = 0
  for (let index = target.end; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === '(') depth++
    else if (token === ')') depth--
    if (depth !== 0 || token === ')') continue
    if (ENDS.has(token)) break
    if (from === -1 && (token === 'from' || (!isUpdate && token === 'using'))) from = index
    else if (from === -1 || !JOINS.has(token)) continue
    count++
    const source = namedAt(text, read, index + 1)
    if (source) sources.push(source)
  }
  return from === -1 ? null : { verb: isUpdate ? 'update' : 'delete', target, sources, more: count > 1, from }
}

/** How DuckDB has such a statement, for the table `table` that it calls `called`. */
function advice(verb: ChangedTable['verb'], table: string, called: string, more: boolean): string {
  const named = sameName(table, called) ? table : `${table} AS ${called}`
  if (verb === 'update') {
    return more
      ? `write UPDATE ${named} SET ... FROM ... WHERE ..., with only the other tables in FROM, and what joins them to ${called} in WHERE.`
      : `write UPDATE ${named} SET ... WHERE ..., without the FROM.`
  }
  return more
    ? `write DELETE FROM ${named} USING ... WHERE ..., with only the other tables in USING, and what joins them to ${called} in WHERE.`
    : `write DELETE FROM ${named} WHERE ...`
}

function reading(text: string): Read {
  const starts: number[] = []
  return { tokens: scanSql(text, starts).tokens, starts }
}

/** The hint for a statement, which `text` begins with, that DuckDB does not take, as what it is to change is another name given in its FROM; null for any other. */
export function aliasHint(text: string): string | null {
  const found = changedTable(text, reading(text))
  if (!found || found.target.path.length > 1) return null
  const { verb, target, sources, more } = found
  const own = sources.filter(({ called }) => sameName(called, target.path[0]))
  // `DELETE orders FROM orders o`, which SQL Server takes too.
  const meant = own.length > 0 ? own : sources.filter(({ path }) => sameName(path.at(-1)!, target.path[0]))
  if (meant.length !== 1) return null
  return `DuckDB has the table to ${verb} by its own name, and not in FROM: ${advice(verb, meant[0].written, meant[0].called, more)}`
}

/**
 * The hint for a statement that ran, and took its own table in FROM for a second copy that nothing ties to the first; and
 * where in the text that copy is named. Null where the rest of the statement names the first, as one that means two does.
 * `sameTable` tells whether two names that are not written alike, but for their last part, are of one table.
 */
export async function secondCopy(
  text: string,
  sameTable: (one: string[], other: string[]) => Promise<boolean>
): Promise<{ hint: string; at: number; length: number } | null> {
  const read = reading(text)
  const { tokens, starts } = read
  const found = changedTable(text, read)
  if (!found) return null
  const { verb, target, sources, more, from } = found
  // What a WITH before the statement gives a name to is no table.
  const queried = (name: string): boolean =>
    tokens[0] === 'with' && tokens.some((token, index) => index < target.start && isName(token) && sameName(unquotedName(token), name) && ['as', '('].includes(tokens[index + 1]))
  let own: Named | undefined
  for (const source of sources) {
    const { path } = source
    if (!sameName(path.at(-1)!, target.path.at(-1)!) || (path.length === 1 && queried(path[0]))) continue
    const alike = path.length === target.path.length && path.every((part, index) => sameName(part, target.path[index]))
    if (alike || (await sameTable(path, target.path))) {
      own = source
      break
    }
  }
  if (!own) return null
  const hidden = sources.some(({ called }) => sameName(called, target.called))
  const tied = tokens.some((token, index) => index > from && tokens[index + 1] === '.' && isName(token) && sameName(unquotedName(token), target.called))
  if (!hidden && tied) return null
  const table = own.written
  const list = verb === 'update' ? 'FROM' : 'USING'
  const hint =
    `DuckDB takes ${table} in ${list} for a second copy of the table, and nothing here ties it to the one that is changed: ` +
    `such a statement ${verb}s every row of ${table}, or none. For only the rows you mean, ${advice(verb, table, own.called, more)}`
  return { hint, at: starts[own.start], length: table.length }
}
