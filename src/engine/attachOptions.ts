/** What an ATTACH statement says of the database it attaches, read from its text. */
import { StatementType } from '@duckdb/node-api'
import { splitStatements } from '../shared/plans'
import { CONTINUED, scanSql } from '../shared/tokens'

/**
 * Options of ATTACH that DuckDB 2.0 leaves out of the options duckdb_databases() lists. A database
 * attached with one of them and opened again without it is not the same: a DEFAULT_TABLE no longer
 * answers to the database's name, and a RECOVERY_MODE no longer holds.
 */
const UNLISTED_OPTIONS = new Set(['default_table', 'recovery_mode'])

/** What `attachOptions` reads out of an ATTACH. The alias and the path are there where it is sure of them. */
export interface AttachOptions {
  /** The options of UNLISTED_OPTIONS it is attached with, in lower case. */
  unlisted: string[]
  /** Whether it is an ATTACH OR REPLACE. */
  replace?: boolean
  alias?: string
  path?: string
}

/**
 * The options of UNLISTED_OPTIONS an ATTACH statement names in its list of options, whether it replaces a
 * database, and the database's alias and path: null for any other statement. Read from its tokens, so that
 * the words in its path, its alias or a comment are not taken for options: a file called recovery_mode.db
 * is attached with none. The list is the one in brackets after the path and the alias. Where the path is
 * not plain text, as when it is worked out by a function, where it ends is not sure: then the brackets the
 * statement ends with are taken for the list, which they are if it has one.
 */
export function attachOptions(text: string): AttachOptions | null {
  const tokens = scanSql(text).tokens.filter((token) => token !== CONTINUED)
  while (tokens.at(-1) === ';') tokens.pop()
  if (tokens[0] !== 'attach') return null
  // A name as DuckDB takes it: in double quotes as it is, else in any case.
  const unquoted = (token: string): string => (token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token)
  const found: AttachOptions = { unlisted: [], replace: tokens[1] === 'or' && tokens[2] === 'replace' }
  let at = 1
  for (const word of ['or', 'replace', 'database', 'if', 'not', 'exists']) {
    if (tokens[at] === word) at++
  }
  let list: number
  if (tokens[at]?.startsWith("'")) {
    // A string split over lines is one string; its pieces stand in a row here.
    let path = ''
    while (tokens[at]?.startsWith("'")) path += tokens[at++].slice(1, -1).replaceAll("''", "'")
    found.path = path
    if (tokens[at] === 'as' && tokens[at + 1] !== undefined) {
      found.alias = unquoted(tokens[at + 1])
      at += 2
    }
    list = tokens[at] === '(' ? at : -1
  } else {
    list = -1
    if (tokens.at(-1) === ')') {
      for (let index = tokens.length - 1, depth = 0; index > 0; index--) {
        if (tokens[index] === ')') depth++
        else if (tokens[index] === '(' && --depth === 0) {
          list = index
          break
        }
      }
    }
  }
  if (list === -1) return found
  // An option's name comes first in the list, and after each comma in it.
  for (let index = list + 1, depth = 1, key = true; index < tokens.length && depth > 0; index++) {
    const token = tokens[index]
    if (depth === 1 && key) {
      const name = unquoted(token).toLowerCase()
      if (UNLISTED_OPTIONS.has(name) && !found.unlisted.includes(name)) found.unlisted.push(name)
    }
    key = false
    if (token === '(') depth++
    else if (token === ')') depth--
    else if (token === ',' && depth === 1) key = true
  }
  return found
}

/**
 * What a statement attaches with, one entry to each ATTACH it may be; none for a statement of another kind.
 * Where the statement's own text is not known, every ATTACH of its batch is read, and what any of them names is
 * taken for this one's: better a database that is not reopened than one reopened without an option it was
 * attached with.
 */
export function attachesOf(type: StatementType, text: string | undefined, batch: string): AttachOptions[] {
  if (type !== StatementType.ATTACH) return []
  if (text !== undefined) return [attachOptions(text)].flatMap((found) => (found ? [found] : []))
  return splitStatements(batch).flatMap((piece) => {
    const found = attachOptions(piece)
    return found ? [{ unlisted: found.unlisted }] : []
  })
}

/**
 * The name DuckDB attaches a file under when it is given none: its file name up to the first dot, as for
 * sales.2024.duckdb, sales. Undefined for a path with a prefix, as md:, s3:// or sqlite: have, or :memory:,
 * which an extension or DuckDB may name otherwise.
 */
export function attachedName(path: string): string | undefined {
  if (path.replace(/^[a-z]:/i, '').includes(':')) return undefined
  // Up to the first dot, as DuckDB takes it, passing over empty pieces: .hidden.duckdb is "hidden".
  const name = path
    .split(process.platform === 'win32' ? /[\\/]/ : /\//)
    .at(-1)!
    .split('.')
    .find((piece) => piece !== '')
  if (name === undefined) return undefined
  // DuckDB will not take the name of one of its own databases for a file, and adds _db to it.
  return /^(main|temp|system)$/i.test(name) ? `${name}_db` : name
}
