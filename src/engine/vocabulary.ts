/** The words of DuckDB's SQL that the editor suggests. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { shortestFirst } from '../shared/functionHelp'
import type { CellValue, FunctionHelp, FunctionSignature, Vocabulary } from '../shared/protocol'

/** What was read of DuckDB's functions on a connection, and the names it had them for. */
const helpRead = new WeakMap<DuckDBConnection, { names: string; read: Pick<Vocabulary, 'help' | 'pragmas'> }>()

/**
 * How DuckDB's functions are called and what they do, and the calls PRAGMA takes: thousands of overloads, which take
 * longer to read than all the other words together. The words are read again after every run, as a script may load an
 * extension, and these only when that brought functions, which `names` then has.
 */
async function readHelp(connection: DuckDBConnection, names: string): Promise<Pick<Vocabulary, 'help' | 'pragmas'>> {
  const before = helpRead.get(connection)
  if (before?.names === names) return before.read
  const rows = (
    await connection.runAndReadAll(
      `SELECT function_name, function_type IN ('table', 'table_macro'), parameters, parameter_types, varargs, return_type, description, examples
       FROM system.main.duckdb_functions()
       WHERE internal AND function_type <> 'pragma' AND system.main.regexp_matches(function_name, '^[A-Za-z][A-Za-z0-9_]*$')
       ORDER BY function_name ASC, description ASC NULLS LAST, examples ASC NULLS LAST`
    )
  ).getRowsJson() as [string, boolean, string[] | null, (string | null)[] | null, string | null, string | null, string | null, string[] | null][]
  const help = new Map<string, FunctionHelp>()
  const signatures = new Map<string, FunctionSignature>()
  for (const [name, table, parameters, types, more, returns, description, examples] of rows) {
    let entry = help.get(name)
    if (!entry) help.set(name, (entry = { name, description: null, example: null, signatures: [] }))
    entry.description ??= description
    entry.example ??= examples?.[0] ?? null
    const names = parameters ?? []
    const key = JSON.stringify([name, table, names, more])
    let signature = signatures.get(key)
    if (!signature) {
      signature = { parameters: names.map((each) => ({ name: each, types: [] })), more, returns: [], table }
      signatures.set(key, signature)
      entry.signatures.push(signature)
    }
    if (returns !== null && !signature.returns.includes(returns)) signature.returns.push(returns)
    signature.parameters.forEach((parameter, i) => {
      const type = types?.[i]
      if (type && !parameter.types.includes(type)) parameter.types.push(type)
    })
  }
  for (const entry of help.values()) {
    entry.signatures.sort(shortestFirst)
    for (const { parameters, returns } of entry.signatures) for (const list of [returns, ...parameters.map(({ types }) => types)]) list.sort()
  }
  const pragmas = (
    await connection.runAndReadAll(
      `SELECT function_name, system.main.bool_or(system.main.len(parameters) > 0) FROM system.main.duckdb_functions()
       WHERE internal AND function_type = 'pragma' GROUP BY 1 ORDER BY 1 ASC`
    )
  ).getRowsJson() as [string, boolean][]
  const read = { help: [...help.values()], pragmas: pragmas.map(([name, given]) => ({ name, arguments: given })) }
  helpRead.set(connection, { names, read })
  return read
}

/** DuckDB's keywords and function names, for the editor to suggest. */
export async function readVocabulary(connection: DuckDBConnection): Promise<Vocabulary> {
  const read = async (sql: string): Promise<CellValue[][]> =>
    (await connection.runAndReadAll(sql)).getRowsJson() as CellValue[][]
  // DuckDB's own functions, named in full: the utility connection is in the home database, where a macro
  // of the same name would otherwise answer in their place. And here as in every lookup of the engine's own,
  // each key of an ORDER BY says ASC: a SET default_order = 'DESC' in any query window holds for this one too.
  const keywords = await read(
    `SELECT keyword_name, system.main.bool_or(keyword_category <> 'unreserved') FROM system.main.duckdb_keywords() GROUP BY 1 ORDER BY 1 ASC`
  )
  // Operators are functions too ("+", "**"); only those called by name are of use here, and DuckDB's own
  // only, which are called by their bare names from any database. The user's macros belong to a database
  // and a schema, and are named from the catalog, where those are known. Not only names in lower case:
  // a few of DuckDB's own have capitals in them (formatReadableSize), and are called by them as well.
  const functions = await read(
    `SELECT function_name, system.main.min(CASE function_type
        WHEN 'table' THEN 'table' WHEN 'table_macro' THEN 'table'
        WHEN 'aggregate' THEN 'aggregate' WHEN 'macro' THEN 'macro' ELSE 'scalar' END),
        system.main.bool_or(function_type IN ('table', 'table_macro')),
        -- unnest is listed as a table function only, but is mostly written in a SELECT list
        system.main.bool_or(function_type NOT IN ('table', 'table_macro')) OR function_name = 'unnest'
     FROM system.main.duckdb_functions()
     WHERE internal AND function_type <> 'pragma' AND system.main.regexp_matches(function_name, '^[A-Za-z][A-Za-z0-9_]*$')
     GROUP BY 1 ORDER BY 1 ASC`
  )
  // The types every database has, by each of their names. Those that are keywords, as integer is, are suggested as
  // keywords already, and those of two words, as "timestamp with time zone", are typed a word at a time.
  const types = await read(
    `SELECT DISTINCT system.main.lower(type_name) FROM system.main.duckdb_types()
     WHERE database_name = 'system' AND system.main.regexp_matches(type_name, '^[A-Za-z][A-Za-z0-9_]*$')
       AND system.main.lower(type_name) NOT IN (SELECT keyword_name FROM system.main.duckdb_keywords())
     ORDER BY 1 ASC`
  )
  // Not their values, among which passwords can be.
  const settings = await read(
    'SELECT name, input_type, description FROM system.main.duckdb_settings() ORDER BY 1 ASC'
  )
  return {
    ...(await readHelp(connection, JSON.stringify(functions))),
    settings: settings.map(([name, type, description]) => ({
      name: String(name),
      type: String(type),
      description: String(description ?? '')
    })),
    types: types.map(([name]) => String(name)),
    keywords: keywords.map(([name, reserved]) => ({ name: String(name), reserved: reserved === true })),
    functions: functions.map(([name, kind, table, value]) => ({
      name: String(name),
      kind: kind as Vocabulary['functions'][number]['kind'],
      table: table === true,
      value: value === true
    }))
  }
}
