/** What Script as CREATE OR REPLACE makes of Script as CREATE, for a view or a macro, and the comments both set again. */
import { sameName, unquotedName } from '../shared/names'
import { scanPlaced } from './placedTokens'
import { literal } from './text'

/** A CREATE statement of a view or a macro, made to put it in the place of the one that is there. */
export function orReplace(create: string): string {
  const replacing = create.replace(/^\s*CREATE\s+(?=(?:TEMP\s+|TEMPORARY\s+)?(?:RECURSIVE\s+)?(?:VIEW|MACRO)\s)/i, 'CREATE OR REPLACE ')
  // Never written as a plain CREATE under this name: that would only fail when it is run.
  if (replacing === create) throw new Error(`This cannot be written with OR REPLACE: ${create.trim().split('\n')[0]}`)
  return replacing
}

/** A number that DuckDB puts behind a name that a column before it has, once or more. */
const NUMBERED = /^(_\d+)+$/

/**
 * The columns of a view that can be given a comment, with the one each has. Where a view has a name more than once, as
 * of SELECT * over a join, DuckDB lists the later ones under names it makes up, such as id_1, with the comment of the
 * first, but COMMENT ON COLUMN knows only the first. `names` has what the view itself calls them, in the same order, and
 * null for each that cannot be told: see `namesInView`. Of those a column is left out that looks as if DuckDB had named
 * it. `unsure` says whether one with a comment was, which may then really be called so.
 */
export function ownColumns<T extends { name: string; comment: unknown }>(listed: T[], names: (string | null)[]): { own: T[]; unsure: boolean } {
  const matches = ({ name }: T, index: number): boolean => {
    const own = names[index]
    return own === null || (name.startsWith(own) && (name === own || NUMBERED.test(name.slice(own.length))))
  }
  const known = names.length === listed.length && listed.every(matches)
  const own: T[] = []
  let unsure = false
  for (const [index, column] of listed.entries()) {
    const told = known ? names[index] : null
    const name = told ?? column.name
    // The first of a name is the one that is known by it.
    if (own.some((other) => sameName(other.name, name))) continue
    const before = told === null ? /^(.*)_\d+$/s.exec(name)?.[1] : undefined
    const first = before === undefined ? undefined : listed.slice(0, index).find((other) => sameName(other.name, before))
    // A second one would have the comment of the first. Where that was left out itself, there is no telling.
    if (first && (first.comment === column.comment || !own.some((other) => sameName(other.name, first.name)))) {
      if (typeof column.comment === 'string' && column.comment !== '') unsure = true
      continue
    }
    own.push({ ...column, name })
  }
  return { own, unsure }
}

/** What is said above the comments of a view where `ownColumns` is unsure. It names no column: a name can have a line break in it. */
export const UNSURE_COLUMNS =
  '-- A column listed under the name of one before it with a number, such as id_1 after id, and with the same\n' +
  '-- comment, was taken for a second id, which can have no comment of its own. If the view does have a column\n' +
  '-- called id_1, set its comment here too.'

/** What of the tree DuckDB makes of a query is looked at here. */
interface Parsed {
  type?: string
  class?: string
  alias?: string
  column_names?: string[]
  function_name?: string
  setop_type?: string
  children?: Parsed[]
  select_list?: Parsed[]
}

/** Whether what stands in a list of columns can be more than one, or none: a *, COLUMNS(...), or the unnest of a struct. */
function canBeSeveral(part: unknown): boolean {
  if (part === null || typeof part !== 'object') return false
  const { class: kind, function_name: called } = part as Parsed
  if (kind === 'STAR' || called?.toLowerCase() === 'unnest' || called?.toLowerCase() === 'unlist') return true
  // Those of a query within it are not its own.
  return kind !== 'SUBQUERY' && Object.values(part).some(canBeSeveral)
}

/** The CREATE statement of a view in two: the names it gives its first columns itself, and its query. Null for another. */
export function viewParts(create: string): { names: string[]; query: string } | null {
  const { tokens, starts } = scanPlaced(create)
  let at = tokens.indexOf('view') + 1
  if (at === 0) return null
  while (tokens[at + 1] === '.') at += 2
  at++
  const names: string[] = []
  if (tokens[at] === '(') {
    for (at++; at < tokens.length && tokens[at] !== ')'; at++) if (tokens[at] !== ',') names.push(nameAsWritten(create, starts[at], tokens[at]))
    at++
  }
  return tokens[at] === 'as' && at + 1 < tokens.length ? { names, query: create.slice(starts[at + 1]).replace(/;\s*$/, '') } : null
}

/** A name in the letter case it has in the text, which its token has not. */
const nameAsWritten = (sql: string, start: number, token: string): string => unquotedName(sql.slice(start, start + token.length))

/**
 * What a view calls its columns, `count` of them, null for each that its text does not tell. `create` is its CREATE
 * statement, and `tree` what DuckDB's json_serialize_sql makes of its query. That only reads the text. To have DuckDB say
 * what the view gives, it would look at all the view reads, and so open a file, or contact an address, that is named in
 * a database of somebody else's, for a script that is there to be read first.
 */
export function namesInView(names: string[], tree: string, count: number): (string | null)[] {
  let node = (JSON.parse(tree) as { statements?: { node?: Parsed }[] }).statements?.[0]?.node
  // The first query of a UNION names its columns, but for one BY NAME, which has those of all.
  while (node?.type === 'SET_OPERATION_NODE' && !node.setop_type?.endsWith('BY_NAME')) node = node.children?.[0]
  const items = node?.type === 'SELECT_NODE' ? (node.select_list ?? []) : []
  const called = ({ alias, class: kind, column_names: path }: Parsed): string | null => alias || (kind === 'COLUMN_REF' && path?.at(-1)) || null
  const several = items.findIndex(canBeSeveral)
  const before = several === -1 ? items : items.slice(0, several)
  const after = several === -1 ? [] : items.slice(items.findLastIndex(canBeSeveral) + 1)
  const found = Array.from({ length: count }, (): string | null => null)
  if (several === -1 ? items.length === count : before.length + after.length <= count) {
    for (const [index, item] of before.entries()) found[index] = called(item)
    for (const [index, item] of after.entries()) found[count - after.length + index] = called(item)
  }
  for (const [index, name] of names.slice(0, count).entries()) found[index] = name
  return found
}

/**
 * The statements that give what is made or replaced its comments again: a CREATE statement does not have them, and DuckDB
 * drops them with what is replaced, without saying so. `on` is what each is on, as COMMENT ON names it; for what is
 * replaced with its database: main.v alone would be the temporary view v of the window, if it has one. Those without a
 * comment are left out.
 */
export function commentsAgain(comments: { on: string; comment: unknown }[]): string[] {
  return comments.flatMap(({ on, comment }) =>
    typeof comment === 'string' && comment !== '' ? [`COMMENT ON ${on} IS ${literal(comment)};`] : []
  )
}
