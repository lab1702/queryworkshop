/**
 * What becomes of the variables of SQL Server. DuckDB has an operator @, for the absolute value, so that `@id` where a table
 * has a column id is no error: `WHERE id = @id` is true of every row whose id is not negative.
 */
import { sameName, unquotedName } from '../shared/names'
import { firstWord } from '../shared/plans'
import { scanSql } from '../shared/tokens'
import type { At } from './hintTokens'
import { isName } from './hintTokens'

/** An @ with a name right behind it, as SQL Server has a variable, that a column is compared with. */
export interface TakenForVariable {
  /** The name, without the @. */
  name: string
  /** Where in the text the @ is. */
  at: number
  /** Whether the column has that very name. */
  same: boolean
}

const NAMED = /@[\p{L}_]/u
/** The operators that compare, each as it is written. `=>` is none: it gives an argument its value. */
const COMPARES = new Set(['=', '==', '<', '>', '<=', '>=', '<>', '!='])
/** What DuckDB makes operators of: as many of these as stand together are one, so that `<@` is that of lists, and `=@` none there is. */
const OPERATOR = /^[-~!@^&|<>+*/%=]$/

/** The tokens of a statement, and where in it each begins. */
interface Read {
  tokens: string[]
  starts: number[]
}

/** Whether the token at `index` is part of an operator that the one before it is part of too. */
const goesOn = ({ tokens, starts }: Read, index: number): boolean =>
  index > 0 && index < tokens.length && OPERATOR.test(tokens[index]) && OPERATOR.test(tokens[index - 1]) && starts[index] === starts[index - 1] + 1

/** Whether the tokens from `first` up to `end` are an operator that compares. */
const compares = ({ tokens }: Read, first: number, end: number): boolean => COMPARES.has(tokens.slice(first, end).join(''))

/** The words that a bracket stands after without being that of a function. */
const BEFORE_BRACKETS = new Set(['where', 'and', 'or', 'not', 'on', 'when', 'having', 'select', 'set', 'then', 'else', 'if'])

/** Whether the bracket at `open` is that of a function. */
const isFunction = (tokens: string[], open: number): boolean => isName(tokens[open - 1]) && !BEFORE_BRACKETS.has(tokens[open - 1])

/** The name of the column that is compared with what begins at `index`, or null where none is. */
function comparedWith(read: Read, index: number): string | null {
  const { tokens } = read
  let at = index - 1
  // In brackets, or given to a function first, as in id = coalesce(@id, id).
  while (tokens[at] === '(' && tokens[at - 1] !== 'in' && isName(tokens[at - 1])) at -= 2
  while (tokens[at] === '(') at--
  let first = at
  while (goesOn(read, first)) first--
  if (compares(read, first, at + 1)) at = first - 1
  else {
    const distinct = tokens[at] === 'from' && tokens[at - 1] === 'distinct'
    if (distinct) at -= tokens[at - 2] === 'not' ? 4 : 3
    else if (tokens[at] === 'in' || tokens[at] === 'between') at--
    else return null
    if (tokens[at] === 'not') at--
  }
  // The column in brackets by itself, and not what a function gives.
  let open = at
  while (tokens[open] === ')') open--
  const brackets = at - open
  at = open
  if (!isName(tokens[at])) return null
  const name = unquotedName(tokens[at])
  if (brackets === 0) return name
  while (tokens[at - 1] === '.' && isName(tokens[at - 2])) at -= 2
  return tokens.slice(at - brackets, at).every((token) => token === '(') && !isFunction(tokens, at - brackets) ? name : null
}

/** The name of the column that what ends before `index` is compared with, or null. */
function comparedNext(read: Read, index: number): string | null {
  const { tokens } = read
  let at = index + 1
  while (goesOn(read, at)) at++
  if (!compares(read, index, at) || !isName(tokens[at])) return null
  while (tokens[at + 1] === '.' && isName(tokens[at + 2])) at += 2
  return tokens[at + 1] === '(' ? null : unquotedName(tokens[at])
}

/** Those of a statement. */
export function takenForVariables(text: string): TakenForVariable[] {
  if (!NAMED.test(text)) return []
  const starts: number[] = []
  const { tokens } = scanSql(text, starts)
  const read = { tokens, starts }
  return tokens.flatMap((token, index): TakenForVariable[] => {
    const next = tokens[index + 1]
    if (token !== '@' || starts[index + 1] !== starts[index] + 1 || !isName(next) || next.startsWith('"') || tokens[index - 1] === '@') return []
    // The end of another operator, such as <@.
    if (goesOn(read, index)) return []
    // A function's value, or a column with its table: no variable is written so.
    if (tokens[index + 2] === '(' || tokens[index + 2] === '.') return []
    const at = starts[index]
    const name = text.slice(at + 1, at + 1 + next.length)
    const before = comparedWith(read, index)
    if (before !== null) return [{ name, at, same: sameName(before, name) }]
    const after = comparedNext(read, index + 2)
    // The other way round it is taken for one only with that name: @x = 5 may well be meant.
    return after !== null && sameName(after, name) ? [{ name, at, same: true }] : []
  })
}

const CHANGES = new Set(['update', 'delete', 'merge'])

/** Whether running a statement updates, deletes or merges, or prepares one that does. */
function changesRows(text: string): boolean {
  const { tokens } = scanSql(text)
  const first = firstWord(text)
  if (CHANGES.has(first)) return true
  if (first === 'explain' && !tokens.some((token) => /^analy[sz]e$/.test(token))) return false
  if (!['with', 'explain', 'prepare'].includes(first)) return false
  return tokens.some((token, index) => CHANGES.has(token) && ['(', ')', 'as', 'analyze', 'analyse'].includes(tokens[index - 1]))
}

/** What would change other rows than its writer means, which is not run; null for a statement that has no such thing. */
export function mistakenChange(text: string): TakenForVariable | null {
  const found = takenForVariables(text).find(({ same }) => same)
  return found && changesRows(text) ? found : null
}

/** How the value of a variable is written; one called as a word that SQL has for itself is set with quotes. */
const setTo = (name: string, reserved = false): string => `SET VARIABLE ${reserved ? `"${name}"` : name} = ...`

/** Why such a statement was not run, and what to write. */
export function refusal({ name }: TakenForVariable): string {
  return (
    `This was not run: in DuckDB @${name} is the absolute value of the column ${name}, and not a variable.\n` +
    `For a variable, run ${setTo(name)}, and write getvariable('${name}') here. If you do mean the absolute value, write abs(${name}).`
  )
}

/** What is said of a statement that ran with any, one line for each name. */
export function variableHint(found: TakenForVariable[]): string {
  const names = found.map(({ name }) => name)
  return names
    .filter((name, index) => names.findIndex((each) => sameName(each, name)) === index)
    .map((name) => `Hint: @${name} is the absolute value of ${name} in DuckDB, and not a variable. For a variable, write getvariable('${name}').`)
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
