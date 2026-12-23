/**
 * What becomes of the variables of SQL Server. DuckDB has an operator @, for the absolute value, so that `@id` where a table
 * has a column id is no error: `WHERE id = @id` is true of every row whose id is not negative.
 */
import { foldName, unquotedName } from '../shared/names'
import { firstWord } from '../shared/plans'
import { scanSql } from '../shared/tokens'
import type { At } from './hintTokens'
import { isName } from './hintTokens'
import { scanPlaced } from './placedTokens'
import type { PlacedTokens } from './placedTokens'

/** An @ with a name right behind it, as SQL Server has a variable, that is likely meant for one. */
export interface TakenForVariable {
  /** The name, without the @. */
  name: string
  /** Where in the text the @ is. */
  at: number
  /** Whether the statement has a column of that very name elsewhere, by itself. */
  same: boolean
  /** Set where only a function called in the statement has it, so that there may be no such column. */
  called?: true
}

const NAMED = /@[\p{L}_]/u
/** The operators that compare, each as it is written. `=>` is none: it gives an argument its value. */
const COMPARES = new Set(['=', '==', '<', '>', '<=', '>=', '<>', '!='])
/** What DuckDB makes operators of: as many of these as stand together are one, so that `<@` is that of lists, and `=@` none there is. */
const OPERATOR = /^[-~!@^&|<>+*/%=]$/

/** Whether the token at `index` is part of an operator that the one before it is part of too. */
const goesOn = ({ tokens, starts }: PlacedTokens, index: number): boolean =>
  index > 0 && index < tokens.length && OPERATOR.test(tokens[index]) && OPERATOR.test(tokens[index - 1]) && starts[index] === starts[index - 1] + 1

/** Where each @ is that is written as a variable of SQL Server is: together with a name, which has no quotes. */
function writtenAsVariables(read: PlacedTokens): number[] {
  const { tokens, starts } = read
  return [...tokens.keys()].filter((index) => {
    const next = tokens[index + 1]
    if (tokens[index] !== '@' || starts[index + 1] !== starts[index] + 1 || !isName(next) || /^["`]/.test(next) || tokens[index - 1] === '@') return false
    // The end of another operator, such as <@.
    if (goesOn(read, index)) return false
    // A function's value, or a column with its table: no variable is written so.
    return tokens[index + 2] !== '(' && tokens[index + 2] !== '.'
  })
}

/** The words that the name of a table comes after, and not that of a column. A FROM is none by itself: IS DISTINCT FROM id. */
const BEFORE_TABLES = new Set(['update', 'into', 'join'])

/**
 * The names a statement has by themselves, which are those of its columns, as far as can be told without looking any of
 * them up. Left out are those with an @ in front, at `variables`, and what is no column for sure: a function, what stands
 * before a dot, the name of an argument, what comes after AS, a type before its text, and the table that is changed.
 * With `functions` those are not left out, but for abs, which is what an @ stands for: year(sold) = @year is meant for a
 * variable as much as year = @year is.
 * Some that are left are no columns either. That does no harm: @name fails in DuckDB where there is no column of the name.
 */
function columnNames({ tokens, starts }: PlacedTokens, variables: number[], functions: boolean): string[] {
  const written = new Set(variables.map((index) => index + 1))
  return tokens.flatMap((token, index) => {
    if (!isName(token) || written.has(index)) return []
    const next = tokens[index + 1]
    if ((next === '(' && (!functions || token === 'abs')) || next === '.' || next?.startsWith("'")) return []
    if ((next === '=' && tokens[index + 2] === '>' && starts[index + 2] === starts[index + 1] + 1) || (next === ':' && tokens[index + 2] === '=')) return []
    let first = index
    while (tokens[first - 1] === '.' && isName(tokens[first - 2])) first -= 2
    const before = tokens[first - 1]
    if (before === 'as' || BEFORE_TABLES.has(before) || (before === 'from' && tokens[first - 2] === 'delete')) return []
    return [unquotedName(token)]
  })
}

/** The words that begin a part of a statement, or join two conditions: what is before one is not compared with what is after it. */
const PARTS = new Set(['select', 'from', 'where', 'on', 'or', 'having', 'qualify', 'set', 'by', 'when', 'then', 'else', 'limit', 'offset', 'values', 'returning', 'using', ';'])

const OPENS = new Set(['(', '[', '{'])
const CLOSES = new Set([')', ']', '}'])

/** Where what compares the value at `index` with something before it begins, or -1 where nothing does. */
function comparisonBefore(read: PlacedTokens, index: number): number {
  const { tokens } = read
  // The value of a query by itself, as in id = (SELECT @id).
  let at = tokens[index - 1] === 'select' && tokens[index - 2] === '(' ? index - 2 : index - 1
  /** Whether what is gone through is an item before that of the value, in a list, or the lower end of a BETWEEN. */
  let past = false
  let low = false
  for (; at >= 0; at--) {
    const token = tokens[at]
    if (CLOSES.has(token)) {
      // What is in brackets of its own.
      for (let depth = 1; depth > 0 && at > 0; ) {
        at--
        if (CLOSES.has(tokens[at])) depth++
        else if (OPENS.has(tokens[at])) depth--
      }
    } else if (OPENS.has(token)) {
      if (tokens[at - 1] === 'in') return at - 1
      past = low = false
    } else if (token === ',') past = true
    else if (token === 'between') {
      if (!past) return at
      low = false
    } else if (token === 'and') {
      // Of a BETWEEN, or it joins two conditions.
      if (low) return -1
      low = true
    } else if (PARTS.has(token)) {
      if (token !== 'from' || tokens[at - 1] !== 'distinct') return -1
      if (!past && !low) return at - (tokens[at - 2] === 'not' ? 3 : 2)
    } else if (OPERATOR.test(token)) {
      const end = at + 1
      while (goesOn(read, at)) at--
      const operator = tokens.slice(at, end).join('')
      // It gives an argument its value.
      if (operator === '=>' || (operator === '=' && tokens[at - 1] === ':')) return -1
      if (!past && !low && COMPARES.has(operator)) return at
    }
  }
  return -1
}

/** The words that a bracket stands after without being that of a function. */
const BEFORE_BRACKETS = new Set(['where', 'and', 'or', 'not', 'on', 'when', 'having', 'select', 'set', 'then', 'else', 'if'])

/** Whether the bracket at `open` is that of a function. */
const isFunction = (tokens: string[], open: number): boolean => isName(tokens[open - 1]) && !BEFORE_BRACKETS.has(tokens[open - 1])

/** Whether a column by itself is compared with the value at `index`, which comes after it. */
function comparedWithColumn(read: PlacedTokens, index: number): boolean {
  const { tokens } = read
  const comparison = comparisonBefore(read, index)
  if (comparison === -1) return false
  let at = comparison - 1
  if (tokens[at] === 'not') at--
  // The column in brackets by itself, and not what a function gives.
  let open = at
  while (tokens[open] === ')') open--
  const brackets = at - open
  at = open
  if (!isName(tokens[at])) return false
  if (brackets === 0) return true
  while (tokens[at - 1] === '.' && isName(tokens[at - 2])) at -= 2
  return tokens.slice(at - brackets, at).every((token) => token === '(') && !isFunction(tokens, at - brackets)
}

/** What of a statement is taken for no variable though it is written as one, each with whether a column has its name too. */
function* found(text: string, functions = false): Generator<TakenForVariable & { read: PlacedTokens; index: number }> {
  if (!NAMED.test(text)) return
  const read = scanPlaced(text)
  const variables = writtenAsVariables(read)
  if (variables.length === 0) return
  const columns = new Set(columnNames(read, variables, false).map(foldName))
  const called = new Set(functions ? columnNames(read, variables, true).map(foldName) : [])
  for (const index of variables) {
    const at = read.starts[index]
    const name = text.slice(at + 1, at + 1 + read.tokens[index + 1].length)
    const column = columns.has(foldName(name))
    const only = !column && called.has(foldName(name))
    yield { name, at, same: column || only, ...(only ? { called: true as const } : {}), read, index }
  }
}

/**
 * Those of a statement: each @name whose name the statement has as that of a column too, and each that a column is
 * compared with, the first of each name only. One that stands alone, as in SELECT @id or WHERE @id > 5, may well be meant.
 */
export function takenForVariables(text: string): TakenForVariable[] {
  const taken = new Map<string, TakenForVariable>()
  for (const { name, at, same, read, index } of found(text)) {
    if (!taken.has(foldName(name)) && (same || comparedWithColumn(read, index))) taken.set(foldName(name), { name, at, same })
  }
  return [...taken.values()]
}

const CHANGES = new Set(['update', 'delete', 'merge'])

/** Where the DO UPDATE of an INSERT that has one begins, or -1. */
const upsertAt = ({ tokens }: PlacedTokens): number => tokens.findIndex((token, index) => token === 'do' && tokens[index + 1] === 'update')

/**
 * Whether running a statement updates, deletes or merges, or prepares one that does. An INSERT is none, whatever it does
 * ON CONFLICT: see `mistakenChange`.
 */
function changesRows(text: string): boolean {
  const { tokens } = scanSql(text)
  const first = firstWord(text)
  if (CHANGES.has(first)) return true
  if (first === 'explain' && !tokens.some((token) => /^analy[sz]e$/.test(token))) return false
  if (!['with', 'explain', 'prepare'].includes(first)) return false
  return tokens.some((token, index) => CHANGES.has(token) && ['(', ')', 'as', 'analyze', 'analyse'].includes(tokens[index - 1]))
}

/**
 * What would change other rows than its writer means, or give them other values, which is not run; null for a statement
 * that has no such thing. The rule is one that can be told in a sentence, and does not go by where the two stand: a
 * change that has @name in it is not run where it has a column of that name too. Whoever means the absolute value
 * writes abs(name), or the @ apart from the name. Of an INSERT it is what comes after ON CONFLICT DO UPDATE that changes
 * rows which are there.
 */
export function mistakenChange(text: string): TakenForVariable | null {
  let changes: boolean | undefined
  for (const { name, at, same, called, read, index } of found(text, true)) {
    if (!same) continue
    changes ??= changesRows(text)
    const upsert = changes ? -1 : upsertAt(read)
    if (changes || (upsert !== -1 && index > upsert)) return { name, at, same, ...(called ? { called } : {}) }
  }
  return null
}

/** How the value of a variable is written; one called as a word that SQL has for itself is set with quotes. */
const setTo = (name: string, reserved = false): string => `SET VARIABLE ${reserved ? `"${name}"` : name} = ...`

/** Why such a statement was not run, and what to write. */
export function refusal({ name, called }: TakenForVariable): string {
  return (
    `This was not run: in DuckDB @${name} is the absolute value of ${called ? 'a' : 'the'} column ${name}, and not a variable.\n` +
    `For a variable, run ${setTo(name)}, and write getvariable('${name}') here. If you do mean the absolute value, write abs(${name}).`
  )
}

/** What is said of a statement that ran with any, one line for each. */
export function variableHint(found: TakenForVariable[]): string {
  return found
    .map(({ name }) => `Hint: @${name} is the absolute value of ${name} in DuckDB, and not a variable. For a variable, write getvariable('${name}').`)
    .join('\n')
}

/** The hint for an error at a variable, or at what gives one its value. */
export function variable({ error, sql, at, before }: At): string | null {
  const says = (name: string, reserved = false): string =>
    `DuckDB has no variables written @${name}: ${setTo(name, reserved)} gives one its value, and getvariable('${name}') reads it.`
  const from = sql.slice(at)
  const name = /^[\p{L}_][\p{L}\p{N}_$#]*/u
  // DuckDB is at the name, for a column there is not, or for a word that cannot be one.
  if (before.at(-1) === '@' && sql[at - 1] === '@' && before.at(-2) !== '@') {
    const reserved = error.startsWith('Parser Error: syntax error')
    const unknown = /^Binder Error: Referenced column "[^"\n]*" (?:not found in FROM clause|was not found because the FROM clause is missing)/.test(error)
    const found = reserved || unknown ? name.exec(from)?.[0] : undefined
    if (found !== undefined && !/^\s*[(.]/.test(from.slice(found.length))) return says(found, reserved)
    return null
  }
  const called = /^@([\p{L}_][\p{L}\p{N}_$#]*)(?!\s*[(.])/u.exec(from)?.[1]
  if (called === undefined) {
    // Written together, =@ is one operator to DuckDB, and none that it has. It is then at the start of what is compared.
    const operator = /^(?:Catalog Error: Scalar Function with name |Binder Error: No function matches the given name and argument types ')([=<>!+*/%|-]+@)(?: does not exist!|\()/.exec(error)?.[1]
    const found = operator === undefined ? -1 : from.indexOf(operator)
    const after = found === -1 ? undefined : name.exec(from.slice(found + operator!.length))?.[0]
    return after === undefined ? null : says(after)
  }
  // SET @n = 5, which stands at the start of its statement.
  const set = before.at(-1) === 'set' && [undefined, ';'].includes(before.at(-2)) && error.startsWith('Parser Error: syntax error at or near "@"')
  // The absolute value of a text or a date, which there is none of.
  const noNumber = /^Binder Error: No function matches the given name and argument types '@\(/.test(error)
  return set || noNumber ? says(called) : null
}
