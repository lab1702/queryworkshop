/**
 * DuckDB compares catalog names (databases, schemas, tables) without regard to
 * case, but it folds only the ASCII letters A to Z: "Äpfel" and "äpfel" are two
 * different databases, while "ÄPFEL" is the same one as "Äpfel". JavaScript's
 * toLowerCase folds every letter, so it would take the first two for one.
 */
export function foldName(name: string): string {
  return name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
}

/** Whether DuckDB takes the two names for the same catalog name. */
export function sameName(a: string, b: string): boolean {
  return foldName(a) === foldName(b)
}

/** A name as SQL has it in double quotes, whatever characters are in it. */
export function quotedName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/** The name a token of SQL is: in double quotes or backticks as it stands in them, else the token itself. */
export function unquotedName(token: string): string {
  const quote = token[0]
  return quote === '"' || quote === '`' ? token.slice(1, -1).replaceAll(quote + quote, quote) : token
}

/**
 * A name as it is where SQL reads it as that name, and in double quotes otherwise. `reserved` holds the words, in
 * lower case, that cannot stand as a name without quotes. While it is not known which those are, every name is
 * quoted, which is always right.
 */
export function nameInSql(name: string, reserved: ReadonlySet<string> | null): string {
  // GO is not a keyword to DuckDB, but a name GO left alone on its line would separate batches.
  const plain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && reserved !== null && !reserved.has(name.toLowerCase()) && !/^go$/i.test(name)
  return plain ? name : quotedName(name)
}

/** The databases DuckDB has in every session, which are not listed among those attached. */
const BUILT_IN_DATABASES = ['system', 'temp']

/** What else decides what a name means in a query window than the database it is in. */
export interface NameScope {
  /** The window's current schema; main where it is left out. */
  schema?: string
  /** The names of the window's temporary tables and views, for the name of a table or a view. */
  temporary?: readonly string[]
}

/**
 * The parts of the name a table, view or macro is called by in a script that runs in the database `current`, given
 * the names of the databases attached. Its schema is left out where it is main, and its database where it is the
 * current one, but not where the schema has the name of a database: DuckDB will not guess whether "sales.orders"
 * means the schema sales or the database, and refuses the name.
 *
 * In a window whose current schema is another than main, main is written too: DuckDB looks in the current schema
 * first. It would find one that is only in main by its name alone, but whether there is another of that name need not
 * be known here, as of one made in a transaction that is still open. And where the window has a temporary table of the
 * name, its database is written as well: the temporary ones are in a main of their own, where DuckDB looks before it
 * looks in that of the database.
 */
export function objectNameParts(
  object: { database: string; schema: string; name: string },
  current: string | undefined,
  databases: readonly string[],
  scope: NameScope = {}
): string[] {
  const { database, schema, name } = object
  const ambiguous = [...databases, ...BUILT_IN_DATABASES].some((each) => sameName(each, schema))
  if ((current !== undefined && !sameName(current, database)) || ambiguous) return [database, schema, name]
  if (!sameName(schema, 'main')) return [schema, name]
  if (scope.temporary?.some((each) => sameName(each, name))) return [database, schema, name]
  return sameName(scope.schema ?? 'main', 'main') ? [name] : [schema, name]
}
