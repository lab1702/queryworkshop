/** Which databases a list has, as the page looks for them: by their files and by their names. */
import { sameName } from '../../../shared/names'
import type { CatalogDatabase } from '../../../shared/protocol'
import type { SavedDatabase, UnavailableDatabase } from './model'
import { samePath } from './paths'

export function notAttached(databases: UnavailableDatabase[], catalog: CatalogDatabase[]): UnavailableDatabase[] {
  return databases.filter((entry) => !catalog.some(({ path }) => path !== null && samePath(path, entry.path)))
}

/**
 * The names a file being opened must not take, each with its database's file: those listed as not
 * available, and those still being reopened from the last session. A reopening that is going to
 * fail is not listed as not available until all of them are done, and a file opened meanwhile
 * would otherwise be given the name the user's query windows mean another file by. One the user
 * has forgotten meanwhile has no name to keep.
 */
export function reservedDatabases(
  unavailable: UnavailableDatabase[],
  reopening: SavedDatabase[],
  forgotten: ReadonlySet<string>
): { name: string; path: string }[] {
  const reserved = unavailable.map(({ name, path }) => ({ name, path }))
  for (const { name, path } of reopening) {
    if (forgotten.has(path) || reserved.some((entry) => samePath(entry.path, path))) continue
    reserved.push({ name, path })
  }
  return reserved
}

/**
 * The catalog as the editor suggests names from it. A database that could not be read for now, as while another
 * program has its file locked, is listed with nothing in it; what it had when it was last read is likelier than that.
 */
export function withLastRead(catalog: CatalogDatabase[], last: CatalogDatabase[]): CatalogDatabase[] {
  if (!catalog.some((database) => database.problem !== undefined)) return catalog
  return catalog.map((database) => {
    if (database.problem === undefined) return database
    const before = last.find(({ name, path }) => name === database.name && path === database.path)
    // All but how it is attached now, so that whatever else is listed of a database is kept too.
    return before ? { ...before, readOnly: database.readOnly, reopenable: database.reopenable, problem: database.problem } : database
  })
}

/**
 * The file of the database attached as `name`: null for one without a file, and undefined when the
 * catalog does not list it, as before the engine has sent it.
 */
export function databaseFileOf(catalog: CatalogDatabase[], name: string): string | null | undefined {
  return catalog.find((database) => sameName(database.name, name))?.path
}
