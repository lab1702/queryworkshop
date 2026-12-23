/** Completion over a database that a test makes up. */
import { afterAll, beforeAll, expect } from 'vitest'
import { EngineSession } from '../../src/engine/session'
import { complete } from '../../src/shared/completion'
import type { CompletionContext, CompletionItem } from '../../src/shared/completion'
import { end, inSession } from './engineSession'

interface Opened {
  session: EngineSession
  context: CompletionContext
}

/**
 * Opens an in-memory database that `setup` fills, for the `describe` or the file this is called in, and closes it
 * after the tests there.
 */
export function completionOver(setup: string): {
  /** What is suggested at the `|` in `sql`, in a window on `database`. */
  at: (sql: string, database?: string) => CompletionItem[]
  /** The names of those suggestions, all of them or those of one kind. */
  labels: (sql: string, kind?: CompletionItem['kind']) => string[]
  /** The session and what completion knows of it, once the tests run. */
  opened: () => Opened
} {
  let session: EngineSession
  let context: CompletionContext
  const { run } = inSession(() => session)

  beforeAll(async () => {
    session = await EngineSession.open(':memory:')
    expect(end(await run(setup, 'setup')).status).toBe('ok')
    context = { catalog: await session.catalog(), database: 'memory', vocabulary: await session.vocabulary() }
  })

  afterAll(() => session.close())

  const at = (sql: string, database = 'memory'): CompletionItem[] => {
    const offset = sql.indexOf('|')
    return complete(sql.replace('|', ''), offset, { ...context, database }).items
  }
  const labels = (sql: string, kind?: CompletionItem['kind']): string[] =>
    at(sql)
      .filter((item) => kind === undefined || item.kind === kind)
      .map((item) => item.label)
  return { at, labels, opened: () => ({ session, context }) }
}
