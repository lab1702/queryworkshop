/** What Script as CREATE OR REPLACE adds to Script as CREATE, for a view or a macro. */
import { literal } from './text'

/** A CREATE statement of a view or a macro, made to put it in the place of the one that is there. */
export function orReplace(create: string): string {
  const replacing = create.replace(/^\s*CREATE\s+(?=(?:TEMP\s+|TEMPORARY\s+)?(?:RECURSIVE\s+)?(?:VIEW|MACRO)\s)/i, 'CREATE OR REPLACE ')
  // Never written as a plain CREATE under this name: that would only fail when it is run.
  if (replacing === create) throw new Error(`This cannot be written with OR REPLACE: ${create.trim().split('\n')[0]}`)
  return replacing
}

/**
 * The statements that give what is replaced its comments again: DuckDB drops them with the old one, and does not say
 * so. `on` is what each is on, as COMMENT ON names it, with its database: main.v alone would be the temporary view v of
 * the window, if it has one. Those without a comment are left out.
 */
export function commentsAgain(comments: { on: string; comment: unknown }[]): string[] {
  return comments.flatMap(({ on, comment }) =>
    typeof comment === 'string' && comment !== '' ? [`COMMENT ON ${on} IS ${literal(comment)};`] : []
  )
}
