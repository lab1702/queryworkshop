/** What Script as CREATE OR REPLACE makes of Script as CREATE, for a view or a macro, and the comments both set again. */
import { sameName } from '../shared/names'
import { literal } from './text'

/** A CREATE statement of a view or a macro, made to put it in the place of the one that is there. */
export function orReplace(create: string): string {
  const replacing = create.replace(/^\s*CREATE\s+(?=(?:TEMP\s+|TEMPORARY\s+)?(?:RECURSIVE\s+)?(?:VIEW|MACRO)\s)/i, 'CREATE OR REPLACE ')
  // Never written as a plain CREATE under this name: that would only fail when it is run.
  if (replacing === create) throw new Error(`This cannot be written with OR REPLACE: ${create.trim().split('\n')[0]}`)
  return replacing
}

/**
 * The columns of a view that can be given a comment, with the one each has. Where a view has a name more than once, as
 * of SELECT * over a join, DuckDB lists the later ones under names it makes up, such as id_1, with the comment of the
 * first, but COMMENT ON COLUMN knows only the first. `names` has what the view itself calls them, in the same order.
 * Where that cannot be told it is null, and a column is left out that looks as if DuckDB had named it. So it is where
 * the table has other columns since, as when it was made again: DuckDB lists those of before until the view is changed,
 * and what is at the same place now may be another column.
 */
export function ownColumns<T extends { name: string; comment: unknown }>(listed: T[], names: string[] | null): T[] {
  /** Whether a column is listed under the name the view has for it, or that with a number, as one before it has the name. */
  const matches = ({ name }: T, index: number): boolean => {
    const own = names?.[index]
    if (own === undefined) return false
    if (name === own) return true
    return name.startsWith(own) && /^(_\d+)+$/.test(name.slice(own.length)) && listed.slice(0, index).some((before) => sameName(before.name, own))
  }
  const known = names?.length === listed.length && listed.every(matches) ? names : null
  const own: T[] = []
  for (const [index, column] of listed.entries()) {
    const name = known ? known[index] : column.name
    const before = known ? name : /^(.*)_\d+$/s.exec(name)?.[1]
    const repeated = before !== undefined && own.some((other) => sameName(other.name, before) && (known !== null || other.comment === column.comment))
    if (!repeated) own.push({ ...column, name })
  }
  return own
}

/**
 * The statements that give what is made or replaced its comments again: a CREATE statement does not have them, and DuckDB
 * drops them with what is replaced, without saying so. `on` is what each is on, as COMMENT ON names it; for what is
 * replaced with its database: main.v alone would be the temporary view v of the window, if it has one. Those without a
 * comment are left out.
 */
export function commentsAgain(comments: { on: string; comment: unknown }[]): string[] {
  return comments.flatMap(({ on, comment }) =>
    typeof comment === 'string' && comment !== '' ? [`COMMENT ON ${on} IS ${literal(comment)};`] : []
  )
}
