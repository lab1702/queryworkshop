/** What went with an engine that stopped, as far as the page knows of it: the rest is in files, and is opened again. */
import { sameName } from '../../../shared/names'
import type { CatalogDatabase } from '../../../shared/protocol'
import type { QueryTab } from './model'

/** The most names said of what is gone. */
const NAMED = 10

function listed(names: string[]): string {
  if (names.length === 1) return names[0]
  const more = names.length - NAMED
  if (more > 0) return `${names.slice(0, NAMED).join(', ')} and ${more} more`
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * What is said of what was only in memory, or is while it can still be kept, which `now` says; null when nothing was.
 * `home` is the database the engine starts in.
 */
export function lostInMemory(catalog: CatalogDatabase[], home: string, now?: 'lost'): string | null {
  const names = catalog
    .filter(({ path, problem }) => path === null && problem === undefined)
    .flatMap(({ name: database, objects, macros, sequences = [] }) =>
      [...objects, ...macros, ...sequences].map(({ schema, name }) =>
        [...(sameName(database, home) ? [] : [database]), ...(sameName(schema, 'main') ? [] : [schema]), name].join('.')
      )
    )
  if (names.length === 0) return null
  if (now) return `Only in memory, and lost: ${listed(names)}.`
  return names.length === 1 ? `This was only in memory and is gone: ${names[0]}.` : `These were only in memory and are gone: ${listed(names)}.`
}

/** What is said of what a query window had of its own, with where it is now; null when it had nothing. */
export function lostInWindow({ temporary = [], variables, schema, database }: Pick<QueryTab, 'temporary' | 'variables' | 'schema' | 'database'>): string | null {
  const said: string[] = []
  if (temporary.length > 0) {
    const names = listed(temporary.map(({ name }) => name))
    const all = temporary.every(({ kind }) => kind === 'table') ? 'table' : temporary.every(({ kind }) => kind === 'view') ? 'view' : 'tables and view'
    said.push(temporary.length === 1 ? `The temporary ${all} of this query window is gone: ${names}.` : `The temporary ${all}s of this query window are gone: ${names}.`)
  }
  if (variables) said.push('The variables set in this query window are gone.')
  if (schema !== undefined) said.push(`This query window was in the schema ${schema}, and is in main of ${database} again.`)
  return said.length > 0 ? said.join(' ') : null
}
