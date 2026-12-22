/** The macros of a database: their parameters, what the defaults of those are, and scripts for them. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { quotedName as ident } from '../shared/names'
import type { CellValue, MacroParameter, MacroScriptAction } from '../shared/protocol'
import { errorText } from './errors'
import { commentsAgain, orReplace } from './replacing'
import { formatted, placeholderName, placeholderType, quoter, schemaIsDatabase, separatorsQuoted } from './scripting'

/**
 * Writes a script for a macro, as Object Explorer's right-click menu offers. SELECT and DROP name
 * it in full, as `scriptObject` does; CREATE names it relative to its database, so that it can make the
 * macro again in another, also with OR REPLACE. Every overload is written, as DuckDB makes and drops them together.
 */
export async function scriptMacro(
  connection: DuckDBConnection,
  request: { action: MacroScriptAction; database: string; schema: string; name: string; table: boolean }
): Promise<string> {
  const { action, database, schema, name, table } = request
  // DuckDB's own functions are named in full, for the reason `readVocabulary` gives.
  const found = (
    await connection.runAndReadAll(
      `SELECT parameters, parameter_types, macro_definition, comment FROM system.main.duckdb_functions()
       WHERE database_name = $1 AND schema_name = $2 AND function_name = $3 AND function_type = $4 AND NOT internal`,
      [database, schema, name, table ? 'table_macro' : 'macro']
    )
  ).getRowsJson() as CellValue[][]
  if (found.length === 0) {
    throw new Error(`"${schema}.${name}" no longer exists in "${database}". Refresh Object Explorer.`)
  }
  const quote = await quoter(connection)
  const target = [database, schema, name].map(quote).join('.')
  if (action === 'drop') return `DROP ${table ? 'MACRO TABLE' : 'MACRO'} ${target};`

  const overloads = found.map(([parameters, types]) => macroParameters(parameters, types))
  const signatures = await askSignatures(connection, target, name, table, overloads)
  // Without them, every parameter is written as if it had no default, and the script says so.
  const written =
    signatures ??
    overloads.map((parameters, overload) => ({
      overload,
      parameters: parameters.map((parameter) => ({ ...parameter, default: null }))
    }))
  const note = signatures
    ? ''
    : '-- DuckDB did not say which parameters of this macro have defaults, or what they are. Check them before running this.\n'

  if (action === 'select') {
    // SSMS-style placeholders for the values a call must give; a parameter with a default may be left out.
    // What is in them comes from the database, and is written as Script as INSERT writes it.
    const calls = written.map(({ parameters }) => {
      const values = parameters
        .filter((parameter) => parameter.default === null)
        .map((parameter) => `<${placeholderName(parameter.name)}${parameter.type === null ? '' : `, ${placeholderType(parameter.type)}`}>`)
        .join(', ')
      return table ? `SELECT *\nFROM ${target}(${values});` : `SELECT ${target}(${values});`
    })
    // Overloads that differ only in parameters with defaults are called the same way.
    return note + separatorsQuoted([...new Set(calls)].join('\n\n'))
  }

  // DuckDB writes "schema.name" for a table or view; the same is written here, and for the same
  // reason the database is named too when a database has the schema's name.
  // A temporary one DuckDB only makes where it is said to be, and named alone.
  const temporary = database === 'temp'
  const relative = temporary ? quote(name) : (await schemaIsDatabase(connection, schema)) ? target : [schema, name].map(quote).join('.')
  const definitions = written.map(({ overload, parameters }) => {
    const list = parameters
      .map(
        (parameter) =>
          `${quote(parameter.name)}${parameter.type === null ? '' : ` ${parameter.type}`}` +
          `${parameter.default === null ? '' : ` := ${parameter.default}`}`
      )
      .join(', ')
    // A table macro's query is bracketed when there are overloads: bare, the comma before the
    // next would be read as part of the query.
    const body = String(found[overload][2])
    return `(${list}) AS ${table ? `TABLE ${written.length > 1 ? `(${body})` : body}` : body}`
  })
  // A table macro's query is laid out as a query; the formatter only crowds an expression.
  const statement = `CREATE ${temporary ? 'TEMP ' : ''}MACRO ${relative}${definitions.join(',\n    ')};`
  const create = table ? await formatted(connection, statement) : statement
  // The body is written as DuckDB keeps it, with the names in it as they were typed, and the formatter
  // may put one of them on a line of its own: a name "go" could be left alone there.
  // One comment is on all the overloads. It is on what the script makes, which is named as the CREATE has it: see `scriptObject`.
  const replacing = action === 'createOrReplace'
  const comments = commentsAgain([
    { on: `${table ? 'MACRO TABLE' : 'MACRO'} ${replacing ? target : relative}`, comment: found[0][3] }
  ])
  return note + separatorsQuoted([replacing ? orReplace(create) : create, ...comments].join('\n\n'))
}

/**
 * A macro's overloads with the defaults of their parameters, in the order DuckDB lists them, or
 * null when DuckDB would not say. Its catalog lists the parameters without their defaults, but
 * the error for a call that no overload can take lists each overload as it was made. The call
 * gives one argument, by a name no overload has: DuckDB turns it down before it looks at the
 * macro's body, so nothing the body names is read, opened or contacted.
 */
async function askSignatures(
  connection: DuckDBConnection,
  target: string,
  name: string,
  table: boolean,
  overloads: MacroParameter[][]
): Promise<MacroSignature[] | null> {
  const taken = new Set(overloads.flat().map((parameter) => parameter.name.toLowerCase()))
  let unknown = 'queryworkshop_no_such_parameter'
  while (taken.has(unknown)) unknown += '_'
  const call = `${target}(${ident(unknown)} := NULL)`
  try {
    const probe = await connection.prepare(table ? `SELECT * FROM ${call}` : `SELECT ${call}`)
    probe.destroySync()
    return null
  } catch (error) {
    return macroSignatures(errorText(error), name, overloads)
  }
}

/** A macro's parameters as `duckdb_functions` lists them: names in one list, types in another. */
export function macroParameters(names: CellValue, types: CellValue): MacroParameter[] {
  const typeList = Array.isArray(types) ? types : []
  return (Array.isArray(names) ? names : []).map((name, index) => {
    const type = typeList[index]
    return { name: String(name), type: typeof type === 'string' ? type : null }
  })
}

/** One overload of a macro, with each parameter's default as DuckDB writes it, or null when it has none. */
export interface MacroSignature {
  /** Which of the overloads the catalog listed it is. */
  overload: number
  parameters: (MacroParameter & { default: string | null })[]
}

/**
 * Reads the overloads of a macro out of DuckDB's error for a call that none of them can take, which
 * lists them as `\tname(a, b INTEGER := 1)`, one to a line. Names are written there as they are,
 * without quotes, so each overload is read against the parameters the catalog lists for one, and a
 * default runs to the comma or bracket that ends it. Null unless every overload the catalog lists is
 * found there, each once, and nothing else is.
 */
export function macroSignatures(message: string, name: string, overloads: MacroParameter[][]): MacroSignature[] | null {
  const marker = 'Candidate macros:\n'
  const start = message.indexOf(marker)
  if (start === -1) return null
  let at = start + marker.length
  const left = overloads.map((_, index) => index)
  const found: MacroSignature[] = []
  while (left.length > 0) {
    if (message[at] !== '\t') return null
    at++
    const head = [name, ident(name)].map((spelling) => `${spelling}(`).find((spelling) => message.startsWith(spelling, at))
    if (head === undefined) return null
    at += head.length
    let read: { parameters: MacroSignature['parameters']; end: number } | null = null
    for (const [place, overload] of left.entries()) {
      read = readSignature(message, at, overloads[overload])
      if (read) {
        found.push({ overload, parameters: read.parameters })
        left.splice(place, 1)
        break
      }
    }
    if (!read) return null
    at = read.end
    if (message[at] === '\n') at++
    else if (at !== message.length) return null
  }
  return message[at] === '\t' ? null : found
}

/** One overload's parameters from `at`, up to and with its closing bracket, if they are these. */
function readSignature(
  message: string,
  at: number,
  parameters: MacroParameter[]
): { parameters: MacroSignature['parameters']; end: number } | null {
  const read: MacroSignature['parameters'] = []
  for (const [index, parameter] of parameters.entries()) {
    if (index > 0) {
      if (!message.startsWith(', ', at)) return null
      at += 2
    }
    const lead = parameter.type === null ? parameter.name : `${parameter.name} ${parameter.type}`
    if (!message.startsWith(lead, at)) return null
    at += lead.length
    let value: string | null = null
    if (message.startsWith(' := ', at)) {
      at += 4
      const end = expressionEnd(message, at)
      if (end === null || end === at) return null
      value = message.slice(at, end)
      at = end
    }
    read.push({ ...parameter, default: value })
  }
  return message[at] === ')' ? { parameters: read, end: at + 1 } : null
}

/** Where an expression that starts at `at` ends: at the first comma or closing bracket outside brackets and quotes. */
function expressionEnd(text: string, at: number): number | null {
  let depth = 0
  for (let i = at; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      // A doubled quote is one inside the string or name.
      let j = i + 1
      while (j < text.length && !(text[j] === ch && text[j + 1] !== ch)) j += text[j] === ch ? 2 : 1
      if (j >= text.length) return null
      i = j
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return ch === ')' ? i : null
      depth--
    } else if (ch === ',' && depth === 0) {
      return i
    }
  }
  return null
}
