/** Finding tables, views, macros, sequences and schemas by a part of their names, for the box above Object Explorer's tree. */
import type { CatalogColumn, CatalogDatabase, CatalogIndex, CatalogMacro, CatalogObject, CatalogSequence } from '../../shared/protocol'

/** A table or view found. `columns` and `indexes` are the ones it was found by, or null when it was found by its own name. */
export interface FoundObject {
  object: CatalogObject
  columns: CatalogColumn[] | null
  indexes: CatalogIndex[] | null
}

/** What was found in a folder: how many, and the ones to list, which are not all of them when there are many. */
export interface FoundIn<T> {
  count: number
  listed: T[]
}

export interface FoundDatabase {
  database: CatalogDatabase
  tables: FoundIn<FoundObject>
  views: FoundIn<FoundObject>
  macros: FoundIn<CatalogMacro>
  sequences: FoundIn<CatalogSequence>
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
  schema: string
}

interface SearchedObject extends Named {
  object: CatalogObject
  /** The names of its columns, in their order, and those of its indexes. */
  columns: string[]
  indexes: string[]
}

interface SearchedDatabase {
  database: CatalogDatabase
  tables: SearchedObject[]
  views: SearchedObject[]
  macros: (Named & { macro: CatalogMacro })[]
  sequences: (Named & { sequence: CatalogSequence })[]
}

const lower = ({ name, schema }: { name: string; schema: string }): Named => ({
  name: name.toLowerCase(),
  qualified: `${schema}.${name}`.toLowerCase(),
  schema: schema.toLowerCase()
})

function searched(database: CatalogDatabase): SearchedDatabase {
  const objects = database.objects.map((object) => ({
    ...lower(object),
    object,
    columns: object.columns.map((column) => column.name.toLowerCase()),
    indexes: (object.indexes ?? []).map((index) => index.name.toLowerCase())
  }))
  return {
    database,
    tables: objects.filter(({ object }) => object.kind === 'table'),
    views: objects.filter(({ object }) => object.kind === 'view'),
    macros: database.macros.map((macro) => ({ ...lower(macro), macro })),
    sequences: (database.sequences ?? []).map((sequence) => ({ ...lower(sequence), sequence }))
  }
}

/**
 * Whether `text` is in the name, or in the name with its schema. The schema `main`, which nearly everything is in,
 * only counts when it is typed in full or with the dot after it: an "a" or "in" would otherwise find everything.
 */
function isNamed({ name, qualified, schema }: Named, text: string): boolean {
  if (name.includes(text)) return true
  return (schema !== 'main' || text === 'main' || text.includes('.')) && qualified.includes(text)
}

function findIn(objects: SearchedObject[], text: string): FoundIn<FoundObject> {
  const byName: FoundObject[] = []
  const byPart: FoundObject[] = []
  for (const each of objects) {
    if (isNamed(each, text)) {
      byName.push({ object: each.object, columns: null, indexes: null })
      continue
    }
    const columns = each.object.columns.filter((_column, index) => each.columns[index].includes(text))
    const indexes = (each.object.indexes ?? []).filter((_index, index) => each.indexes[index].includes(text))
    if (columns.length > 0 || indexes.length > 0) byPart.push({ object: each.object, columns, indexes })
  }
  const found = [...byName, ...byPart]
  let rows = 0
  // The one that reaches the limit is still listed, with all the columns and indexes it was found by.
  const last = found.findIndex(({ columns, indexes }) => (rows += 1 + (columns?.length ?? 0) + (indexes?.length ?? 0)) >= MOST_LISTED)
  return { count: found.length, listed: last < 0 ? found : found.slice(0, last + 1) }
}

/** How many things were found in the database: a table found by its columns is one. */
export const countFound = ({ tables, views, macros, sequences, schemas }: FoundDatabase): number =>
  tables.count + views.count + macros.count + sequences.count + schemas.count

/** The first of all that was found in a folder where nothing is found but by its own name. */
const firstOf = <T>(found: T[]): FoundIn<T> => ({ count: found.length, listed: found.slice(0, MOST_LISTED) })

/**
 * Finds what has a text in its name, whatever the case, in every database of `catalog`. A table or view is also found
 * by its columns and indexes; those found that way come after the ones found by their own names. A database nothing was found in is
 * left out, unless what is in it could not be read: that there is nothing in it to find is then not known.
 *
 * The names are put in lower case once, at the first search, and not again for each letter typed.
 */
export function objectFinder(catalog: CatalogDatabase[]): (text: string) => FoundDatabase[] {
  let databases: SearchedDatabase[] | undefined
  return (filter) => {
    const text = filter.trim().toLowerCase()
    databases ??= catalog.map(searched)
    return databases
      .map(({ database, tables, views, macros, sequences }) => ({
        database,
        tables: findIn(tables, text),
        views: findIn(views, text),
        macros: firstOf(macros.filter((macro) => isNamed(macro, text)).map(({ macro }) => macro)),
        sequences: firstOf(sequences.filter((sequence) => isNamed(sequence, text)).map(({ sequence }) => sequence)),
        schemas: firstOf((database.schemas ?? []).filter((schema) => schema.toLowerCase().includes(text)))
      }))
      .filter((found) => countFound(found) > 0 || found.database.problem !== undefined)
  }
}
