/** What the statements of a script would make, for an estimated plan of one that uses it: nothing of the script has been run. */
import { sameName, unquotedName } from '../shared/names'
import { leadingWords } from '../shared/plans'
import type { ScriptPlace } from '../shared/protocol'
import { CONTINUED, scanSql } from '../shared/tokens'
import { attachOptions, attachedName } from './attachOptions'

type Kind = 'table' | 'function' | 'schema' | 'sequence' | 'type' | 'index' | 'prepared' | 'database' | 'column'

/** One thing a statement makes. */
interface Made {
  kind: Kind
  /** Its name, with what is written in front of it. Of a column, that of its table. */
  name: string[]
  /** Of a column, its own. */
  column?: string
  temporary: boolean
  place: ScriptPlace
}

/** What an error says is not there. */
interface Missing {
  kind: Kind
  name: string
  /** Set where the schema it would be in is not there either, or the database. */
  within?: string
}

const KINDS: Record<string, Kind> = {
  table: 'table',
  view: 'table',
  macro: 'function',
  function: 'function',
  schema: 'schema',
  sequence: 'sequence',
  type: 'type',
  index: 'index'
}

/** The words that may come between CREATE or DROP and the kind of thing. */
const BEFORE_KIND = new Set(['or', 'replace', 'temp', 'temporary', 'persistent', 'unique', 'recursive', 'macro'])

/** The words a statement starts with that makes something, or takes it away again. */
const TELLING = new Set(['create', 'alter', 'drop', 'attach', 'detach', 'prepare', 'deallocate', 'begin', 'start', 'rollback', 'abort'])

const isName = (token: string | undefined): token is string => token !== undefined && (token.startsWith('"') || /^[\p{L}_]/u.test(token))

/** The name that starts at `at`, in its parts, and where it is over. */
function nameAt(tokens: string[], at: number): { name: string[]; end: number } {
  const name: string[] = []
  while (isName(tokens[at])) {
    name.push(unquotedName(tokens[at++]))
    if (tokens[at] !== '.') break
    at++
  }
  return { name, end: at }
}

const skip = (tokens: string[], at: number, ...words: string[]): number => {
  for (const word of words) if (tokens[at] === word) at++
  return at
}

/**
 * The columns that a CREATE TABLE or VIEW gives what it makes, as far as its text has them by name: those it lists, or
 * those of its query that are a name or have one after an AS. `tokens` are those after its own name.
 */
function columnsOf(tokens: string[]): string[] {
  const listed = tokens[0] === '('
  let depth = 0
  let from = listed ? 0 : -1
  const columns: string[] = []
  for (const [index, token] of tokens.entries()) {
    if (token === ')' && --depth === 0 && listed) return columns
    if (from === -1 && depth === 0 && token === 'select') from = index
    if (from !== -1 && listed && depth === 1 && isName(token) && (tokens[index - 1] === '(' || tokens[index - 1] === ',')) columns.push(unquotedName(token))
    if (from !== -1 && !listed && depth === 0) {
      const next = tokens[index + 1]
      const last = next === undefined || next === ',' || next === 'from' || next === ';'
      if (last && index > from && isName(token)) columns.push(unquotedName(token))
      if (token === 'from') return columns
    }
    if (token === '(') depth++
  }
  return columns
}

/** What an error of DuckDB's says is not there, or null for an error that says something else. */
function missingIn(error: string): Missing | null {
  const nowhere = /^Catalog Error: (.+?) with name "([\s\S]+?)" does not exist because schema "([\s\S]+?)" does not exist/.exec(error)
  if (nowhere) return { kind: kindOf(nowhere[1]), name: nowhere[2].split('.').at(-1)!, within: nowhere[3] }
  const thing = /^Catalog Error: (.+?) with name ([\s\S]+?) does not exist!/.exec(error)
  if (thing) return { kind: kindOf(thing[1]), name: thing[2] }
  const prepared = /^Binder Error: Prepared statement "([\s\S]+?)" does not exist/.exec(error)
  if (prepared) return { kind: 'prepared', name: prepared[1] }
  const column =
    /^Binder Error: Referenced column "([\s\S]+?)" not found/.exec(error) ??
    /^Binder Error: Table "[\s\S]+?" does not have a column (?:named|with name) "([\s\S]+?)"/.exec(error) ??
    /^Binder Error: Referenced update column ([\s\S]+?) not found in table/.exec(error)
  return column && { kind: 'column', name: column[1] }
}

/** "Scalar Function" and "Table Function" are of a macro alike. */
const kindOf = (said: string): Kind => KINDS[said.toLowerCase().split(' ').at(-1)!] ?? 'table'

/** Where a name is looked for that does not say in which database or schema it is. */
export interface Surroundings {
  database: string
  schema: string
}

/** The things that the statements gone through so far would have made by now. */
export class MadeEarlier {
  private made: Made[] = []
  /** Those of before the transaction that is open, which a ROLLBACK goes back to. */
  private before: Made[] | null = null

  /** Goes on past a statement of the script. `place` is asked for only where the statement makes something. */
  pass(statement: string, place: () => ScriptPlace): void {
    const [first] = leadingWords(statement, 1)
    if (!TELLING.has(first)) return
    if (first === 'begin' || first === 'start') {
      this.before = [...this.made]
      return
    }
    if (first === 'rollback' || first === 'abort') {
      this.made = this.before ?? this.made
      this.before = null
      return
    }
    const tokens = scanSql(statement).tokens.filter((token) => token !== CONTINUED)
    const make = (kind: Kind, name: string[], more: { column?: string; temporary?: boolean } = {}): void => {
      if (name.length > 0) this.made.push({ kind, name, temporary: false, ...more, place: place() })
    }
    if (first === 'attach') {
      const { alias, path } = attachOptions(statement) ?? {}
      const name = alias ?? (path === undefined ? undefined : attachedName(path))
      if (name !== undefined) make('database', [name])
    } else if (first === 'detach') {
      const { name } = nameAt(tokens, skip(tokens, 1, 'database', 'if', 'exists'))
      this.drop('database', name)
    } else if (first === 'prepare') make('prepared', nameAt(tokens, 1).name)
    else if (first === 'deallocate') this.drop('prepared', nameAt(tokens, skip(tokens, 1, 'prepare')).name)
    else if (first === 'alter') this.alter(tokens, make)
    else this.createOrDrop(tokens, make)
  }

  private createOrDrop(tokens: string[], make: (kind: Kind, name: string[], more?: { column?: string; temporary?: boolean }) => void): void {
    let at = 1
    // A DROP MACRO TABLE is of a macro.
    while (BEFORE_KIND.has(tokens[at]) && !(tokens[at] === 'macro' && tokens[at + 1] !== 'table')) at++
    const kind = tokens.slice(1, at + 1).includes('macro') ? 'function' : KINDS[tokens[at]]
    if (kind === undefined) return
    const temporary = tokens.slice(1, at).some((word) => word === 'temp' || word === 'temporary')
    const { name, end } = nameAt(tokens, skip(tokens, at + 1, 'if', 'not', 'exists'))
    this.drop(kind, name)
    if (tokens[0] === 'drop') return
    make(kind, name, { temporary })
    if (kind !== 'table') return
    for (const column of columnsOf(tokens.slice(end))) make('column', name, { column, temporary })
  }

  private alter(tokens: string[], make: (kind: Kind, name: string[], more?: { column?: string }) => void): void {
    if (KINDS[tokens[1]] !== 'table') return
    const { name, end } = nameAt(tokens, skip(tokens, 2, 'if', 'exists'))
    if (tokens[end] === 'rename' && tokens[end + 1] === 'to') {
      const { name: renamed } = nameAt(tokens, end + 2)
      if (renamed.length > 0) make('table', [...name.slice(0, -1), ...renamed])
      return
    }
    if (tokens[end] === 'add') {
      const { name: added } = nameAt(tokens, skip(tokens, end + 1, 'column', 'if', 'not', 'exists'))
      if (added.length > 0) make('column', name, { column: added[0] })
    } else if (tokens[end] === 'rename') {
      const from = nameAt(tokens, skip(tokens, end + 1, 'column'))
      const { name: renamed } = nameAt(tokens, skip(tokens, from.end, 'to'))
      if (renamed.length > 0) make('column', name, { column: renamed[0] })
    }
  }

  private drop(kind: Kind, name: string[]): void {
    const last = name.at(-1)
    if (last === undefined) return
    this.made = this.made.filter((each) => !((each.kind === kind || (kind === 'table' && each.kind === 'column')) && sameName(each.name.at(-1)!, last)))
  }

  /**
   * What `statement` could not be planned without that one before it would have made: its name, as the error `error` has
   * it, and where that statement is. Null where the statement fails for another reason, or would fail all the same.
   */
  async lackedBy(statement: string, error: string, surroundings: () => Promise<Surroundings | null>): Promise<{ name: string; place: ScriptPlace } | null> {
    if (this.made.length === 0) return null
    const missing = missingIn(error)
    if (!missing) return null
    const { kind, name, within } = missing
    const latest = (test: (each: Made) => boolean): Made | undefined => this.made.findLast(test)
    if (kind === 'prepared') {
      const found = latest((each) => each.kind === 'prepared' && sameName(each.name[0], name))
      return found ? { name, place: found.place } : null
    }
    // A database that is not attached yet DuckDB takes for a schema.
    const database = (kind === 'schema' ? name : within)?.split('.')[0]
    const attached = database === undefined ? undefined : latest((each) => each.kind === 'database' && sameName(each.name[0], database))
    if (attached) return { name: database!, place: attached.place }

    const candidates = this.made.filter((each) =>
      each.kind !== kind ? false : kind === 'column' ? sameName(each.column!, name) : sameName(each.name.at(-1)!, name)
    )
    if (candidates.length === 0) return null
    const around = await surroundings()
    if (!around) return null
    const { tokens } = scanSql(statement)
    // Of one that is named in a string only, as a sequence is, there is no more to go by.
    const found = candidates.findLast((each) => {
      const uses = chainsTo(tokens, each.name.at(-1)!)
      return uses.length === 0 ? kind !== 'column' : uses.some((use) => isOne(use, each, around))
    })
    return found ? { name, place: found.place } : null
  }
}

/** The names in a statement that end in `last`, each in its parts. */
function chainsTo(tokens: string[], last: string): string[][] {
  const found: string[][] = []
  for (let at = 0; at < tokens.length; at++) {
    if (!isName(tokens[at]) || tokens[at - 1] === '.') continue
    const { name, end } = nameAt(tokens, at)
    if (sameName(name.at(-1)!, last)) found.push(name)
    at = end - 1
  }
  return found
}

/** Whether a name in a statement is that of what another makes, seen from the database and the schema the window is in. */
function isOne(use: string[], { name, temporary }: Made, { database, schema }: Surroundings): boolean {
  const inTemp = (parts: string[]): boolean => parts.length > 1 && sameName(parts[0], 'temp')
  // A temporary one is found by its name alone, or in `temp`.
  if (temporary || inTemp(name)) return use.length === 1 || inTemp(use)
  if (inTemp(use)) return false
  const told = (parts: string[]): string[] => parts.slice(0, -1).filter((part) => ![database, schema, 'main'].some((usual) => sameName(part, usual)))
  const [a, b] = [told(use), told(name)]
  return a.length === b.length && a.every((part, index) => sameName(part, b[index]))
}
