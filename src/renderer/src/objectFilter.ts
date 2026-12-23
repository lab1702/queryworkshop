/** Finding databases, tables, views, macros, sequences, types and schemas by a part of their names, for the box above Object Explorer's tree. */
import type { CatalogColumn, CatalogDatabase, CatalogIndex, CatalogMacro, CatalogObject, CatalogSequence, CatalogTrigger, CatalogType } from '../../shared/protocol'

/** A table or view found. `columns`, `indexes` and `triggers` are the ones it was found by, or null when it was found by its own name. */
export interface FoundObject {
  object: CatalogObject
  columns: CatalogColumn[] | null
  indexes: CatalogIndex[] | null
  triggers: CatalogTrigger[] | null
}

/**
 * What there is to show in a folder: how many, and the ones to list, which are not all of them when there are many.
 * `matched` is how many of them were found by the text, which come first: the others are there with a database found
 * by its own name.
 */
export interface FoundIn<T> {
  count: number
  listed: T[]
  matched: number
}

export interface FoundDatabase {
  database: CatalogDatabase
  /** Whether it was found by its own name. */
  named: boolean
  /** Whether all that is in it is shown, and not only what was found in it. */
  whole: boolean
  /** Set where it is found by its name alone, and a part of that: it then takes no more than a row among what else is found. */
  startsClosed: boolean
  tables: FoundIn<FoundObject>
  views: FoundIn<FoundObject>
  macros: FoundIn<CatalogMacro>
  sequences: FoundIn<CatalogSequence>
  types: FoundIn<CatalogType>
  /** The names of schemas, main not among them. */
  schemas: FoundIn<string>
}

/**
 * How many rows a folder lists of what was found, before it only says how many more there are. A letter or two can be
 * in most of the names there are, and in tens of thousands of columns: drawing them all would hold up the typing
 * that narrows them down.
 */
export const MOST_LISTED = 200

/** A name in lower case. */
interface Named {
  name: string
  /** With its schema, as the tree shows it. */
  qualified: string
  /** With its database and schema, and with only its database where it is in main, as SQL can name it. */
  full: string[]
  schema: string
}

interface SearchedObject extends Named {
  object: CatalogObject
  /** The names of its columns, in their order, and those of its indexes and triggers. */
  columns: string[]
  indexes: string[]
  triggers: string[]
}

interface SearchedDatabase {
  database: CatalogDatabase
  tables: SearchedObject[]
  views: SearchedObject[]
  macros: (Named & { macro: CatalogMacro })[]
  sequences: (Named & { sequence: CatalogSequence })[]
  types: (Named & { type: CatalogType })[]
}

const lower = (database: string, { name, schema }: { name: string; schema: string }): Named => ({
  name: name.toLowerCase(),
  qualified: `${schema}.${name}`.toLowerCase(),
  full: [`${database}.${schema}.${name}`, ...(schema === 'main' ? [`${database}.${name}`] : [])].map((each) => each.toLowerCase()),
  schema: schema.toLowerCase()
})

function searched(database: CatalogDatabase): SearchedDatabase {
  const objects = database.objects.map((object) => ({
    ...lower(database.name, object),
    object,
    columns: object.columns.map((column) => column.name.toLowerCase()),
    indexes: (object.indexes ?? []).map((index) => index.name.toLowerCase()),
    triggers: (object.triggers ?? []).map((trigger) => trigger.name.toLowerCase())
  }))
  return {
    database,
    tables: objects.filter(({ object }) => object.kind === 'table'),
    views: objects.filter(({ object }) => object.kind === 'view'),
    macros: database.macros.map((macro) => ({ ...lower(database.name, macro), macro })),
    sequences: (database.sequences ?? []).map((sequence) => ({ ...lower(database.name, sequence), sequence })),
    types: (database.types ?? []).map((type) => ({ ...lower(database.name, type), type }))
  }
}

/** A text looked for, in lower case. */
interface Sought {
  /** As it was typed, and as it is without the double quotes SQL has around names, where that is another text. */
  texts: string[]
  /** Each way to take a text with dots in it for a table's name and what a column of it starts with. */
  parts: { table: string; column: string }[]
}

/**
 * A text to look for. The double quotes in it are left out, as in the names that are copied and dragged out of the tree, and two
 * are one in the name. What has a quote in its name is still found by it.
 */
function soughtFor(filter: string): Sought {
  const text = filter.trim().toLowerCase()
  const plain = text.replace(/"("?)/g, '$1').trim()
  const texts = plain === '' || plain === text ? [text] : [text, plain]
  const parts = texts.flatMap((each) =>
    [...each.matchAll(/\./g)].flatMap(({ index }) => (index > 0 ? [{ table: each.slice(0, index), column: each.slice(index + 1) }] : []))
  )
  return { texts, parts }
}

/**
 * Whether the text is in the name, or in the name with its schema, or, with a dot in it, in the name with its database
 * too. The schema `main`, which nearly everything is in, only counts when it is typed in full or with the dot after it:
 * an "a" or "in" would otherwise find everything.
 */
function isNamed({ name, qualified, full, schema }: Named, { texts }: Sought): boolean {
  return texts.some((text) => {
    if (name.includes(text)) return true
    if (text.includes('.')) return full.some((each) => each.includes(text))
    return (schema !== 'main' || text === 'main') && qualified.includes(text)
  })
}

/** What the columns of a table found by `table.column` start with, where the text names this table and has a dot after it. */
function columnStarts({ full }: Named, { parts }: Sought): string[] {
  return parts.flatMap(({ table, column }) => (full.some((each) => each === table || each.endsWith(`.${table}`)) ? [column] : []))
}

function findIn(objects: SearchedObject[], sought: Sought): FoundIn<FoundObject> {
  const byName: FoundObject[] = []
  const byPart: FoundObject[] = []
  for (const each of objects) {
    if (isNamed(each, sought)) {
      byName.push({ object: each.object, columns: null, indexes: null, triggers: null })
      continue
    }
    const has = (name: string): boolean => sought.texts.some((text) => name.includes(text))
    const starts = columnStarts(each, sought)
    const columns = each.object.columns.filter(
      (_column, index) => has(each.columns[index]) || starts.some((start) => each.columns[index].startsWith(start))
    )
    // An index is named with its table's schema, which is also how its name is copied.
    const inSchema = (name: string): string => each.full[0].slice(0, each.full[0].length - each.name.length) + name
    const indexes = (each.object.indexes ?? []).filter(
      (_index, index) => has(each.indexes[index]) || (sought.parts.length > 0 && has(inSchema(each.indexes[index])))
    )
    const triggers = (each.object.triggers ?? []).filter((_trigger, index) => has(each.triggers[index]))
    if (columns.length > 0 || indexes.length > 0 || triggers.length > 0) byPart.push({ object: each.object, columns, indexes, triggers })
  }
  return firstRows([...byName, ...byPart])
}

/** As many of the tables or views found as there is room for with the columns, indexes and triggers they were found by. */
function firstRows(found: FoundObject[], matched = found.length): FoundIn<FoundObject> {
  let rows = 0
  // The one that reaches the limit is still listed, with all that it was found by.
  const last = found.findIndex(
    ({ columns, indexes, triggers }) => (rows += 1 + (columns?.length ?? 0) + (indexes?.length ?? 0) + (triggers?.length ?? 0)) >= MOST_LISTED
  )
  return { count: found.length, listed: last < 0 ? found : found.slice(0, last + 1), matched }
}

/** How many things were found in the database: a table found by its columns is one, and so is the database itself. */
export const countFound = ({ named, ...found }: FoundDatabase): number => (named ? 1 : 0) + matchedIn(found)

const matchedIn = ({ tables, views, macros, sequences, types, schemas }: Omit<FoundDatabase, 'named'>): number =>
  tables.matched + views.matched + macros.matched + sequences.matched + types.matched + schemas.matched

/** The first of all that was found in a folder where nothing is found but by its own name. */
const firstOf = <T>(found: T[], matched = found.length): FoundIn<T> => ({ count: found.length, listed: found.slice(0, MOST_LISTED), matched })

/** Everything in a database, as it is shown while nothing is looked for. */
export function everythingIn(database: CatalogDatabase): FoundDatabase {
  const all = <T>(listed: T[]): FoundIn<T> => ({ count: listed.length, listed, matched: 0 })
  const objects = (kind: CatalogObject['kind']): FoundIn<FoundObject> =>
    all(database.objects.filter((object) => object.kind === kind).map((object) => ({ object, columns: null, indexes: null, triggers: null })))
  return {
    database,
    named: false,
    whole: true,
    startsClosed: false,
    tables: objects('table'),
    views: objects('view'),
    macros: all(database.macros),
    sequences: all(database.sequences ?? []),
    types: all(database.types ?? []),
    schemas: all(database.schemas ?? [])
  }
}

/** Everything in a database that was found by its own name: what was found in it first, and then the rest. */
function wholeOf(found: FoundDatabase): FoundDatabase {
  const everything = everythingIn(found.database)
  const objects = (first: FoundIn<FoundObject>, all: FoundIn<FoundObject>): FoundIn<FoundObject> => {
    const already = new Set(first.listed.map(({ object }) => object))
    return firstRows([...first.listed, ...all.listed.filter(({ object }) => !already.has(object))], first.matched)
  }
  const others = <T>(first: FoundIn<T>, all: FoundIn<T>): FoundIn<T> => firstOf([...new Set([...first.listed, ...all.listed])], first.matched)
  return {
    ...found,
    whole: true,
    tables: objects(found.tables, everything.tables),
    views: objects(found.views, everything.views),
    macros: others(found.macros, everything.macros),
    sequences: others(found.sequences, everything.sequences),
    types: others(found.types, everything.types),
    schemas: others(found.schemas, everything.schemas)
  }
}

/** Whether a text is a part of the name of a database, or that name with the dot that SQL has after it. */
export function databaseIsNamed(name: string, filter: string): boolean {
  const lowered = name.toLowerCase()
  return soughtFor(filter).texts.some((text) => lowered.includes(text) || text === `${lowered}.`)
}

/**
 * Finds what has a text in its name, whatever the case, in every database of `catalog`. A table or view is also found
 * by its columns, indexes and triggers; those found that way come after the ones found by their own names. A database nothing was found in is
 * left out, unless what is in it could not be read: that there is nothing in it to find is then not known.
 *
 * A database is found by its own name too, and has all that is in it then, to be looked through: where the text is the
 * whole name, or nothing in the database has it. Where something has and the text is only a part, as "or" is of
 * memory, that is what is shown, and not buried among the rest.
 *
 * The names are put in lower case once, at the first search, and not again for each letter typed.
 */
export function objectFinder(catalog: CatalogDatabase[]): (text: string) => FoundDatabase[] {
  let databases: SearchedDatabase[] | undefined
  return (filter) => {
    const sought = soughtFor(filter)
    databases ??= catalog.map(searched)
    return databases.flatMap(({ database, tables, views, macros, sequences, types }) => {
      const inDatabase = `${database.name.toLowerCase()}.`
      const schemas = (database.schemas ?? []).filter((schema) =>
        sought.texts.some((text) => (text.includes('.') ? inDatabase + schema.toLowerCase() : schema.toLowerCase()).includes(text))
      )
      const found: FoundDatabase = {
        database,
        named: databaseIsNamed(database.name, filter),
        whole: false,
        startsClosed: false,
        tables: findIn(tables, sought),
        views: findIn(views, sought),
        macros: firstOf(macros.filter((macro) => isNamed(macro, sought)).map(({ macro }) => macro)),
        sequences: firstOf(sequences.filter((sequence) => isNamed(sequence, sought)).map(({ sequence }) => sequence)),
        types: firstOf(types.filter((type) => isNamed(type, sought)).map(({ type }) => type)),
        schemas: firstOf(schemas)
      }
      const nothingIn = matchedIn(found) === 0
      if (found.named) {
        const exactly = sought.texts.some((text) => text === database.name.toLowerCase() || text === inDatabase)
        return [exactly || nothingIn ? { ...wholeOf(found), startsClosed: !exactly && database.problem === undefined } : found]
      }
      return nothingIn && database.problem === undefined ? [] : [found]
    })
  }
}
