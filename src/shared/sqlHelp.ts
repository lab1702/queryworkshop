/**
 * What to tell of a place in a SQL script without being asked to complete it: the parameters of the function whose
 * arguments are being typed, and what the name under the mouse is. Read as `complete` reads the text, and as with that
 * nothing here may fail on SQL that is half written.
 */
import {
  QUERY_STARTS,
  QueryColumns,
  Suggestions,
  TABLE_INTRODUCERS,
  clauseBefore,
  enclosingBrackets,
  fieldsAt,
  finishedAt,
  introducesTable,
  isCalled,
  lex,
  readStatement,
  scopeAt,
  selectAliases
} from './completion'
import type { CompletionContext, KnownColumns, TableReference, Token } from './completion'
import { codeBlock, describeFunction, hasOptions, helpOf, macroSignatures, plainText, signaturesFor, writeSignature } from './functionHelp'
import { sameName } from './names'
import type { CatalogMacro, CatalogObject, FunctionSignature } from './protocol'
import { cursorBracket, isName, isPunct } from './tokenTests'

/** How a function can be called, for the hint while its arguments are typed. */
export interface CallHelp {
  signatures: {
    label: string
    /** Markdown. */
    documentation: string
    /** Where each parameter is in the label, and what it takes where the label does not say. */
    parameters: { start: number; end: number; documentation: string }[]
    /** The parameter being typed; past the last one when there is none for it. */
    active: number
  }[]
  /** The first that has room for the arguments there are. */
  active: number
}

/** What is known of the name at a place, as Markdown, and where that name is. */
export interface NameHelp {
  from: number
  to: number
  text: string
}

/** Words after which a name with brackets is one being given or filled, and no call: INSERT INTO t (a), WITH q(a) AS. */
const NAMES_BEFORE_BRACKETS = new Set(['into', 'table', 'view', 'macro', 'function', 'with', 'recursive', 'as', 'references', 'exists'])

/** The overloads shown of a function in a hover; the hint while typing pages through them all. */
const MOST_SIGNATURES = 4

/** The columns named of a query in WITH or in brackets. */
const MOST_COLUMNS = 12

/** A name as it is written, with those joined to it by dots, by the tokens it starts and ends with. */
interface Chain {
  first: number
  last: number
  parts: string[]
}

/** The names joined by dots that end at token `last`. */
function chainTo(tokens: Token[], last: number): Chain {
  const parts = [tokens[last].value]
  let first = last
  while (isPunct(tokens[first - 1], '.') && isName(tokens[first - 2])) {
    first -= 2
    parts.unshift(tokens[first].value)
  }
  return { first, last, parts }
}

/** The first token of the statement token `index` is in, and the one after its last. */
function statementAround(tokens: Token[], index: number): { start: number; end: number } {
  let start = index
  while (start > 0 && !isPunct(tokens[start - 1], ';')) start--
  let end = index
  while (end < tokens.length && !isPunct(tokens[end], ';')) end++
  return { start, end }
}

/** The user's macro a name means, as DuckDB finds it, or else one of that name in any schema: see `Suggestions.resolve`. */
function findMacro({ catalog, database, schema: current = 'main' }: CompletionContext, parts: string[]): { macro: CatalogMacro; database: string } | undefined {
  const name = parts.at(-1)!
  const schema = parts.at(-2)
  const all = catalog.flatMap((each) =>
    each.macros.filter((macro) => sameName(macro.name, name)).map((macro) => ({ macro, database: each.name }))
  )
  const here = all.filter((each) => sameName(each.database, database))
  // A bare name, or one after its database alone, is looked up in the window's current schema first.
  const own = here.find(({ macro }) => sameName(macro.schema, current))
  if (parts.length === 1) return own ?? here.find(({ macro }) => sameName(macro.schema, 'main')) ?? here[0] ?? all[0]
  if (parts.length > 3 || schema === undefined) return undefined
  if (parts.length === 3) {
    return all.find((each) => sameName(each.database, parts[0]) && sameName(each.macro.schema, schema))
  }
  return (
    here.find(({ macro }) => sameName(macro.schema, schema)) ??
    (sameName(schema, database) ? own : undefined) ??
    all.find((each) => sameName(each.database, schema) && sameName(each.macro.schema, 'main'))
  )
}

/** What is known of a function that is called. */
interface Called {
  name: string
  signatures: FunctionSignature[]
  /** Markdown. */
  documentation: string
}

/** The function or macro called by the name that ends at token `last`, which an open bracket follows; null when it is no call. */
function calledAt(tokens: Token[], inside: Int32Array, last: number, context: CompletionContext): Called | null {
  if (!isName(tokens[last])) return null
  const chain = chainTo(tokens, last)
  const { start, end } = statementAround(tokens, chain.first)
  const before = chain.first - 1
  // After something finished comes no call: count(*) FILTER (...), FROM t x(a, b), SELECT * REPLACE (...).
  if (finishedAt(tokens, start, before) || NAMES_BEFORE_BRACKETS.has(tokens[before]?.word ?? '')) return null
  let asTable = false
  if (before >= start) {
    asTable = tokens[before].word === 'call' || (TABLE_INTRODUCERS.has(tokens[before].word) && introducesTable(tokens, inside, start, before))
    if (isPunct(tokens[before], ',')) asTable = readStatement(tokens, inside, start, end, new Set(), undefined).tableCommas.has(before)
  }
  // A macro of the user's hides a function of DuckDB's of the same name.
  const own = findMacro(context, chain.parts)
  if (own) {
    const { macro, database } = own
    return {
      name: macro.name,
      signatures: macroSignatures(macro),
      documentation: `${macro.table ? 'Table macro' : 'Macro'} in ${plainText(`${database}.${macro.schema}`)}`
    }
  }
  const help = chain.parts.length === 1 && tokens[last].kind === 'word' ? helpOf(context.vocabulary, chain.parts[0]) : undefined
  if (!help) return null
  return { name: help.name, signatures: signaturesFor(help.signatures, asTable), documentation: describeFunction(help) }
}

/**
 * The parameters of the call the cursor at `offset` is in the brackets of; null when it is in none, or in a comment or
 * a string. `chosen` is the index of the signature the user has paged to, which stays while it has room for the
 * arguments.
 */
export function callHelp(sql: string, offset: number, context: CompletionContext, chosen?: number): CallHelp | null {
  const { tokens, blocked } = lex(sql, offset)
  // A number and a name in quotes are arguments like any other.
  const within = tokens.find((token) => token.start < offset && offset <= token.end)
  if (blocked && (!within || within.kind === 'string')) return null
  const inside = enclosingBrackets(tokens)
  const before = tokens.findLastIndex((token) => token.end <= offset)
  if (before === -1) return null
  const { start } = statementAround(tokens, before + (isPunct(tokens[before], ';') ? 1 : 0))
  let open = cursorBracket(tokens, inside, start, before)
  // Out of brackets that only group, as in round((a + b), but not out of a query, nor of an IN list.
  while (open !== -1 && !QUERY_STARTS.has(tokens[open + 1]?.word ?? '') && !isName(tokens[open - 1])) open = inside[open]
  if (open < 1) return null
  const called = calledAt(tokens, inside, open - 1, context)
  if (!called) return null

  // The commas at the level of the brackets, and not those in a list or a struct.
  let argument = 0
  let first = open + 1
  let literals = 0
  for (let k = open + 1; k <= before; k++) {
    if (inside[k] !== open) continue
    if (isPunct(tokens[k], '[') || isPunct(tokens[k], '{')) literals++
    else if (isPunct(tokens[k], ']') || isPunct(tokens[k], '}')) literals = Math.max(0, literals - 1)
    else if (literals === 0 && isPunct(tokens[k], ',')) {
      argument++
      first = k + 1
    }
  }
  // An argument given by its name: header = true, and a := 1 for a macro. In an expression "a = 1" compares.
  const [by, second] = [tokens[first + 1], tokens[first + 2]]
  const assigns = isPunct(by, ':') && isPunct(second, '=')
  const given = isName(tokens[first]) && (isPunct(by, '=') || assigns) ? tokens[first].value : null

  const signatures = called.signatures.map((signature) => {
    const named =
      given !== null && (assigns || signature.table) ? signature.parameters.findIndex(({ name }) => sameName(name, given)) : -1
    // Past the first of one with options come those, in any order.
    const option = named === -1 && hasOptions(signature) && argument > 0
    const written = writeSignature(called.name, signature, named)
    const rest = argument >= signature.parameters.length && signature.more !== null
    const wanted = named !== -1 ? named : rest ? -1 : argument
    const at = option ? -1 : written.parameters.findIndex(({ index }) => index === wanted)
    const options = signature.parameters.slice(1).map(({ name }) => name)
    return {
      label: written.label,
      documentation: [
        called.documentation,
        // Dozens, for choosing one: in the way of the script once that is written.
        hasOptions(signature) && named === -1 ? `Options, each as name = value: ${plainText(options.join(', '))}` : ''
      ]
        .filter((part) => part !== '')
        .join('\n\n'),
      parameters: written.parameters.map(({ start, end, index }) => {
        const parameter = signature.parameters[index]
        const types = parameter && !written.label.slice(start, end).includes(' ') && parameter.types.length > 1 ? parameter.types : []
        return { start, end, documentation: types.length === 0 ? '' : `${parameter.name}: ${types.join(', ')}` }
      }),
      active: at === -1 ? written.parameters.length : at,
      room: signature.more !== null || argument < Math.max(signature.parameters.length, 1)
    }
  })
  if (signatures.length === 0) return null
  const stays = chosen !== undefined && signatures[chosen]?.room
  return {
    signatures: signatures.map(({ label, documentation, parameters, active }) => ({ label, documentation, parameters, active })),
    active: stays ? chosen : Math.max(0, signatures.findIndex(({ room }) => room))
  }
}

/** A table or view: its kind, database and schema. Without a database it is a temporary one of the query window. */
function describeTable(object: CatalogObject, database: string | undefined): string {
  const { kind, schema, name, columns } = object
  const count = `${columns.length} ${columns.length === 1 ? 'column' : 'columns'}`
  if (database === undefined) return `${codeBlock(name)}\nTemporary ${kind} of this query window, ${count}`
  return `${codeBlock(name)}\n${kind === 'view' ? 'View' : 'Table'} in ${plainText(`${database}.${schema}`)}, ${count}`
}

/** What the name at `offset` is: a column, a table, or a function that is called. Null for anything else. */
export function nameHelp(sql: string, offset: number, context: CompletionContext): NameHelp | null {
  // Comments give no tokens, and strings are no names.
  const { tokens } = lex(sql, -1)
  // The cursor, from which it is asked by its key, may be at the end of the name.
  const over = tokens.findIndex((token) => isName(token) && token.start <= offset && offset < token.end)
  const at = over === -1 ? tokens.findIndex((token) => isName(token) && token.end === offset) : over
  const token = tokens[at]
  if (!isName(token)) return null
  const inside = enclosingBrackets(tokens)
  const chain = chainTo(tokens, at)
  const help = (text: string): NameHelp => ({ from: tokens[chain.first].start, to: token.end, text })

  if (isPunct(tokens[at + 1], '(')) {
    const called = calledAt(tokens, inside, at, context)
    if (called) {
      const shown = called.signatures.slice(0, MOST_SIGNATURES).map((signature) => codeBlock(writeSignature(called.name, signature).label))
      const more = called.signatures.length - shown.length
      return help([...shown, more > 0 ? `and ${more} more` : '', called.documentation].filter((part) => part !== '').join('\n\n'))
    }
  }

  const suggestions = new Suggestions(context, '')
  // A word that cannot be a name without quotes is one of the statement's own, but for a name after a dot.
  if (token.kind === 'word' && chain.parts.length === 1 && suggestions.reservedWords.has(token.word)) return null
  const { start, end } = statementAround(tokens, at)
  const { references: all, ctes, tableCommas } = readStatement(tokens, inside, start, end, suggestions.reservedWords, undefined)
  // The row ON CONFLICT DO UPDATE could not insert: written nowhere as a table, and known by its name alone.
  const excluded = all.find((reference) => reference.alias === 'excluded' && tokens[reference.at - 1]?.word === 'do')
  const references = all.filter((reference) => reference !== excluded)
  const queries = new QueryColumns(tokens, inside, start, end, references, ctes, (parts) => suggestions.resolve(parts), context.files)
  const before = chain.first - 1

  const table = (parts: string[]): string | null => {
    const object = suggestions.resolve(parts)
    if (object && suggestions.isTemporary(object)) return describeTable(object, undefined)
    const database = object && context.catalog.find(({ objects }) => objects.includes(object))
    return object && database ? describeTable(object, database.name) : null
  }
  const query = (name: string, { columns, complete }: KnownColumns, what: string): string => {
    const names = columns.map((column) => column.name).filter((each) => each !== '')
    const more = names.length > MOST_COLUMNS || !complete ? ', ...' : ''
    const list = names.length === 0 ? '' : `, with ${plainText(names.slice(0, MOST_COLUMNS).join(', '))}${more}`
    return `${codeBlock(name)}\n${what}${list}`
  }
  /** What a table is that the statement names, where it names it or by its alias. */
  const referenced = (reference: TableReference, alias: boolean): string | null => {
    const { parts } = reference
    if (parts === null) {
      return reference.alias !== null && alias ? query(reference.alias, queries.of(reference), reference.source ? `Alias of the file ${plainText(reference.source.file)}` : 'Alias of a query or a function') : null
    }
    const defined = parts.length === 1 ? queries.defined(parts[0], reference.at) : undefined
    const text = defined ? query(parts[0], defined, 'Query defined in WITH') : table(parts)
    return text && alias ? `${codeBlock(reference.alias!)}\nAlias of\n${text}` : text
  }

  // Where a table is named, whatever columns there are of the name. Also where the statement only names it, as DROP TABLE does.
  const introduced = before >= start && TABLE_INTRODUCERS.has(tokens[before].word) && introducesTable(tokens, inside, start, before)
  const named = references.find((reference) => reference.at === chain.first && reference.parts !== null)
  if (named || introduced || tableCommas.has(before)) {
    const parts = named?.parts ?? chain.parts
    // On the schema or the database in front of it nothing is said of the table.
    if (parts.length !== chain.parts.length) return null
    const text = named ? referenced(named, false) : table(parts)
    return text === null ? null : help(text)
  }
  if (ctes.some(({ open, name }) => open > at && sameName(name, token.value)) && !finishedAt(tokens, start, before)) {
    const cte = ctes.find(({ open, name }) => open > at && sameName(name, token.value))!
    // Its name where it is defined, before AS and its brackets.
    if (tokens.slice(at + 1, cte.open).every((each) => each.word === 'as' || each.kind !== 'word' || inside[tokens.indexOf(each)] === at + 1)) {
      return help(query(cte.name, queries.defined(cte.name, cte.close) ?? { columns: [], complete: false, owner: null }, 'Query defined in WITH'))
    }
  }
  // The alias where it is given, right after its table; what comes after any other AS is a new name as well.
  const aliased = references.find(
    (reference) => reference.alias !== null && sameName(reference.alias, token.value) && givesAlias(tokens, inside, reference, at)
  )
  if (aliased) {
    const text = referenced(aliased, true)
    return text === null ? null : help(text)
  }
  if (tokens[before]?.word === 'as' || isVariable(tokens, start, chain.first)) return null

  const scope = scopeAt(tokens, inside, start, before, new Set(ctes.map(({ open }) => open)))
  // INSERT INTO t SELECT a FROM u: the columns of the query are those of u.
  const clause = clauseBefore(tokens, inside, start, before)
  const selecting = clause !== -1 && tokens.slice(start, at).some((each, k) => each.word === 'select' && inside[start + k] === inside[at])
  const filled = filledAt(tokens, inside, references, at)
  const seen = references.filter((reference) => {
    // Beside the table that INSERT fills, those its query reads have no columns there.
    if (filled && inside[reference.at] === inside[filled.at]) return reference === filled
    return scope.sees(reference) && !(selecting && tokens[reference.at - 1]?.word === 'into' && inside[reference.at] === inside[at])
  })
  const byName = (name: string): TableReference | undefined => {
    const aliases = seen.filter(({ alias }) => alias !== null && sameName(alias, name))
    const names = seen.filter((reference) => isCalled(reference, name))
    return scope.nearest([...aliases, ...names]) ?? (excluded && sameName(name, 'excluded') ? excluded : undefined)
  }
  const column = (reference: TableReference, name: string): string | null => {
    const known = queries.of(reference)
    const found = known.columns.find((each) => sameName(each.name, name))
    if (!found) return null
    const code = codeBlock([found.name, found.type, found.nullable ? '' : 'NOT NULL'].filter((part) => part !== '').join(' '))
    const { alias } = reference
    const owner = known.owner ?? alias
    const also = known.owner !== null && alias !== null && !sameName(alias, known.owner) ? ` (${alias})` : ''
    return `${code}\nColumn of ${owner === null ? 'a query' : plainText(`${owner}${also}`)}`
  }

  if (chain.parts.length > 1) {
    const owner = chain.parts.slice(0, -1)
    const reference = owner.length === 1 ? byName(owner[0]) : undefined
    if (reference) {
      const text = column(reference, token.value)
      return text === null ? null : help(text)
    }
    const object = suggestions.resolve(owner)
    const written = object && references.some(({ parts }) => parts !== null && suggestions.resolve(parts) === object)
    const found = written ? object.columns.find(({ name }) => sameName(name, token.value)) : undefined
    if (!object) {
      const field = fieldsAt(references, queries, scope, owner).find(({ name }) => sameName(name, token.value))
      return field ? help(`${codeBlock(`${field.name} ${field.type}`)}\nField of ${plainText(owner.join('.'))}`) : null
    }
    return found ? help(`${codeBlock(`${found.name} ${found.type}${found.nullable ? '' : ' NOT NULL'}`)}\nColumn of ${plainText(object!.name)}`) : null
  }
  // c in c.name: the table it stands for.
  if (isPunct(tokens[at + 1], '.')) {
    const reference = byName(token.value)
    const text = reference ? referenced(reference, reference.alias !== null) : null
    return text === null ? null : help(text)
  }
  const alias = selectAliases(tokens, inside, start, before, undefined, (word) => context.vocabulary.keywords.some(({ name }) => name === word)).some(
    (name) => sameName(name, token.value)
  )
  const byAlias = `${codeBlock(token.value)}\nAlias given in the SELECT list`
  // ORDER BY takes the alias where a column has the same name, and the other clauses the column.
  if (alias && tokens[clause - 1]?.word === 'order') return help(byAlias)
  const holders = seen.filter((reference) => queries.of(reference).columns.some(({ name }) => sameName(name, token.value)))
  const nearest = scope.nearest(holders)
  if (nearest) {
    const same = holders.filter((reference) => inside[reference.at] === inside[nearest.at])
    return help([...new Set(same.map((reference) => column(reference, token.value)))].join('\n\n'))
  }
  return alias ? help(byAlias) : null
}

/** Whether the name at token `at` is where the statement gives a table its alias: right after its name or its brackets. */
function givesAlias(tokens: Token[], inside: Int32Array, reference: TableReference, at: number): boolean {
  let k = reference.at
  if (reference.parts !== null) k += 2 * reference.parts.length - 1
  // Up to the end of the brackets of a query or of a call, which are all inside one of the same level.
  while (k < at && (inside[k] !== inside[reference.at] || isPunct(tokens[k], '(') || isPunct(tokens[k], ')') || tokens[k].word === 'as')) k++
  return k === at
}

/**
 * The table that INSERT fills, where the name at token `at` can only be a column of that one: in the list of columns
 * after its name, in ON CONFLICT and in RETURNING. What the query of the INSERT reads is not seen there.
 */
function filledAt(tokens: Token[], inside: Int32Array, references: TableReference[], at: number): TableReference | undefined {
  const around = new Set([-1])
  for (let open = inside[at]; open !== -1; open = inside[open]) around.add(open)
  const filled = references.findLast(
    (reference) =>
      reference.at < at &&
      around.has(inside[reference.at]) &&
      tokens[reference.at - 1]?.word === 'into' &&
      tokens[reference.at - 2]?.word !== 'merge'
  )
  if (!filled?.parts) return undefined
  let after = filled.at + 2 * filled.parts.length - 1
  // INSERT INTO t AS x (a, b).
  if (tokens[after]?.word === 'as') after += 2
  // INSERT INTO t (SELECT ...) has a query in its brackets.
  if (inside[at] === after && !QUERY_STARTS.has(tokens[after + 1].word)) return filled
  for (let k = after; k < at; k++) {
    if (inside[k] !== inside[filled.at]) continue
    if (tokens[k].word === 'returning' || (tokens[k].word === 'conflict' && tokens[k - 1].word === 'on')) return filled
  }
  return undefined
}

/** The names separated by commas from token `from` on, and the index after them. */
function namesFrom(tokens: Token[], from: number): { names: string[]; end: number } {
  const names: string[] = []
  let end = from
  while (isName(tokens[end])) {
    names.push(tokens[end++].value)
    if (!isPunct(tokens[end], ',')) break
    end++
  }
  return { names, end }
}

/**
 * Whether the name at token `at` is a value of its own, which hides a column of the same name: a parameter of a lambda
 * around it, as in LAMBDA x, i: x + i, or what [x + 1 FOR x IN l IF x > 1] goes through the list by. An arrow makes no
 * lambda here: DuckDB takes one only where a setting says so, and otherwise it reads a field of JSON.
 */
function isVariable(tokens: Token[], start: number, at: number): boolean {
  const has = (names: string[]): boolean => names.some((name) => sameName(name, tokens[at].value))
  // Back through the brackets around the name, of every kind, passing over those that are closed before it.
  let closed = 0
  // The last comma before it in the brackets looked at, which ends a lambda.
  let comma = -1
  for (let k = at - 1; k >= start; k--) {
    if (isPunct(tokens[k], ')') || isPunct(tokens[k], ']') || isPunct(tokens[k], '}')) closed++
    else if (isPunct(tokens[k], '(') || isPunct(tokens[k], '[') || isPunct(tokens[k], '{')) {
      if (closed > 0) closed--
      else if (isPunct(tokens[k], '[') && has(comprehended(tokens, k, at))) return true
      else comma = -1
    } else if (closed > 0) continue
    else if (isPunct(tokens[k], ',')) comma = Math.max(comma, k)
    else if (tokens[k].word === 'lambda') {
      const { names, end } = namesFrom(tokens, k + 1)
      if (comma < end && has(names)) return true
    }
  }
  return false
}

/** The names that the list comprehension in the bracket at `open` has at token `at`; none in the list it goes through. */
function comprehended(tokens: Token[], open: number, at: number): string[] {
  let names: string[] = []
  // Where the list it goes through starts, once that is found.
  let list = -1
  let depth = 0
  for (let k = open + 1; k < tokens.length && !isPunct(tokens[k], ';'); k++) {
    const token = tokens[k]
    if (isPunct(token, '(') || isPunct(token, '[') || isPunct(token, '{')) depth++
    else if (isPunct(token, ')') || isPunct(token, ']') || isPunct(token, '}')) {
      if (depth-- === 0) break
    } else if (depth > 0) continue
    else if (list === -1 && token.word === 'for') {
      const given = namesFrom(tokens, k + 1)
      names = given.names
      list = given.end
    } else if (list !== -1 && token.word === 'if' && k < at) return names
  }
  return at < list ? names : []
}
