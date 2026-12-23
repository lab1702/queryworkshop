/** The scripts Object Explorer's right-click menu writes for what is neither a table, a view nor a macro. */
import type { DuckDBConnection } from '@duckdb/node-api'
import { quotedName as ident } from '../shared/names'
import type { CellValue, PartKind, PartScriptAction } from '../shared/protocol'
import { commentsAgain } from './replacing'
import { createdIn, formatted, formattedTrigger, quoter, schemaIsDatabase, separatorsQuoted } from './scripting'
import { onTable, readSurroundings, withoutDatabase } from './triggers'

export interface PartScriptRequest {
  action: PartScriptAction
  kind: PartKind
  database: string
  schema: string
  name: string
  /** The table of a trigger, whose name is only its own among those of its table. */
  table?: string
}

/** DuckDB's list of each kind but the schemas, and what it calls the name in it. DuckDB's own functions are named in full, for the reason `readVocabulary` gives. */
const LISTS = {
  index: { list: 'indexes', name: 'index_name', columns: 'sql, comment, table_name' },
  sequence: { list: 'sequences', name: 'sequence_name', columns: 'sql, comment, start_value, min_value, max_value, cycle, increment_by' },
  type: { list: 'types', name: 'type_name', columns: 'NULL, comment' },
  trigger: { list: 'triggers', name: 'trigger_name', columns: 'sql, comment' }
}

/**
 * Writes a script for an index, a sequence, a type, a trigger or a schema. As `scriptObject` does, DROP names it in full, and
 * CREATE relative to its database, so that it can make it again in another.
 */
export async function scriptPart(connection: DuckDBConnection, request: PartScriptRequest): Promise<string> {
  const { action, kind, database, schema, name, table } = request
  const quote = await quoter(connection)
  const written = (parts: string[]): string => parts.map(quote).join('.')
  const gone = (): Error => new Error(`"${kind === 'schema' ? name : `${schema}.${name}`}" no longer exists in "${database}". Refresh Object Explorer.`)
  const rows = async (sql: string, values: string[]): Promise<CellValue[][]> =>
    (await connection.runAndReadAll(sql, values)).getRowsJson() as CellValue[][]

  if (kind === 'schema') {
    const found = await rows('SELECT 1 FROM system.main.duckdb_schemas() WHERE database_name = $1 AND schema_name = $2', [database, name])
    if (found.length === 0) throw gone()
    return action === 'drop' ? `DROP SCHEMA ${written([database, name])};` : `CREATE SCHEMA ${quote(name)};`
  }

  const { list, name: column, columns } = LISTS[kind]
  const [found] = await rows(
    `SELECT ${columns} FROM system.main.duckdb_${list}() WHERE database_name = $1 AND schema_name = $2 AND ${column} = $3` +
      (kind === 'trigger' ? ' AND table_name = $4' : ''),
    [database, schema, name, ...(kind === 'trigger' ? [table ?? ''] : [])]
  )
  if (!found) throw gone()
  if (action === 'drop') {
    if (kind === 'trigger') return `DROP TRIGGER ${quote(name)} ON ${written([database, schema, table ?? ''])};`
    return `DROP ${kind.toUpperCase()} ${written([database, schema, name])};`
  }

  const [sql, comment, more, least, most, cycles, step] = found
  // With the database where the schema has the name of one, which DuckDB would not know it from.
  const place = (await schemaIsDatabase(connection, schema)) ? [database, schema] : createdIn(database, schema)
  const called = written([...place, name])
  const comments = commentsAgain([{ on: `${kind.toUpperCase()} ${called}`, comment }])
  const script = (create: string): string => separatorsQuoted([create, ...comments].join('\n\n'))
  switch (kind) {
    case 'index':
      return script(await formatted(connection, onTable(createdBy(sql, request), written([...place, String(more)]))))
    case 'trigger': {
      const own = withoutDatabase(createdBy(sql, request), database, await readSurroundings(connection, database, quote(database)))
      return script(await formattedTrigger(connection, onTable(own, written([...place, table ?? '']))))
    }
    case 'type': {
      // DuckDB has no CREATE statement for one. What it is made of is written out, the types of the user's own in it too.
      const [[definition]] = await rows(`SELECT system.main.typeof(CAST(NULL AS ${[database, schema, name].map(ident).join('.')}))`, [])
      return script(`CREATE TYPE ${called} AS ${String(definition)};`)
    }
    case 'sequence': {
      // DuckDB writes the name without its schema, and without the quotes it may need. It has START as the value that comes next.
      const text = createdBy(sql, request)
      const options = text.slice(text.lastIndexOf(' INCREMENT BY '))
      const next = / START (-?\d+) /.exec(options)?.[1]
      const moved = next !== undefined && next !== String(more)
      // Past its last value it has none that comes next, and DuckDB takes no START there.
      const outside = (value: string): boolean => BigInt(value) > BigInt(String(most)) || BigInt(value) < BigInt(String(least))
      if (next !== undefined && cycles !== true && outside(next)) {
        // In a copy of the database it is as if it had been made with that START.
        const first = outside(String(more)) ? String(BigInt(String(step)) < 0n ? most : least) : String(more)
        return script(
          '-- It has given its last value, so that none comes next. This makes it anew, from its first value on.\n' +
            `CREATE SEQUENCE ${called}${options.replace(` START ${next} `, ` START ${first} `)}`
        )
      }
      return script(
        (moved ? `-- START is the value that comes next, so that it goes on from there. It was made with START ${String(more)}.\n` : '') +
          `CREATE SEQUENCE ${called}${options}`
      )
    }
  }
}

/** The CREATE statement DuckDB has for it. */
function createdBy(sql: CellValue, { schema, name }: PartScriptRequest): string {
  if (typeof sql !== 'string' || sql.trim() === '') throw new Error(`DuckDB has no CREATE statement for "${schema}.${name}".`)
  return sql
}
