/**
 * What is said of a statement that ran without an error and may not have done what its writer thinks, and where it wrote a
 * file. A person from SQL Server would take what it says of itself for what it says there.
 */
import { resolve } from 'node:path'
import { StatementType } from '@duckdb/node-api'
import type { DuckDBConnection } from '@duckdb/node-api'
import { scanSql } from '../shared/tokens'
import type { ConnectionProfiling } from './profiling'
import { swallowedWord } from './missingSemicolons'
import { isRelativePath } from './sqlServerHints'
import { sameTable } from './sameTable'
import { secondCopy } from './targetAgain'
import { takenForVariables, variableHint } from './variableHints'

/** A hint on a statement, and what in its text it is about: `length` characters from `at` on. */
export interface RanHint {
  text: string
  at: number
  length: number
}

/** The hints on a statement that has run. `connection` is that of its window, which is only asked where names lead. */
export async function ranHints(connection: DuckDBConnection, profiling: ConnectionProfiling, type: StatementType, text: string): Promise<RanHint[]> {
  const hints: RanHint[] = []
  const variables = takenForVariables(text)
  if (variables.length > 0) hints.push({ text: variableHint(variables), at: variables[0].at, length: variables[0].name.length + 1 })
  const copy = type === StatementType.UPDATE || type === StatementType.DELETE ? await secondCopy(text, (one, other) => sameTable(connection, profiling, one, other)) : null
  if (copy) hints.push({ text: `Hint: ${copy.hint}`, at: copy.at, length: copy.length })
  const swallowed = await swallowedWord(connection, text)
  if (swallowed) {
    const { word, at } = swallowed
    const said = `Hint: ${word} was not run: DuckDB took it for another name of what is before it. Put ; at the end of the statement above it, and run ${word} by itself if it is still meant.`
    hints.push({ text: said, at, length: word.length })
  }
  return hints
}

/** The whole path of what a COPY or an EXPORT wrote, where the statement has only a part of it; null for any other. */
export function writtenTo(type: StatementType, text: string): string | null {
  if (type !== StatementType.COPY && type !== StatementType.EXPORT) return null
  const { tokens } = scanSql(text)
  let depth = 0
  const before = tokens.findIndex((token, index) => {
    if (token === '(') depth++
    else if (token === ')') depth--
    return depth === 0 && (token === 'to' || (type === StatementType.EXPORT && token === 'database')) && /^['"]/.test(tokens[index + 1] ?? '')
  })
  const written = before === -1 ? undefined : tokens[before + 1]
  if (written === undefined) return null
  const path = written.slice(1, -1).replaceAll(written[0].repeat(2), written[0])
  return path !== '' && isRelativePath(path) ? resolve(path) : null
}

/** Whether what an EXPLAIN gives is a plan drawn in letters, to be read in lines, and not one for another program. */
export function drawsPlan(type: StatementType, text: string | undefined): boolean {
  if (type !== StatementType.EXPLAIN || text === undefined) return false
  const { tokens } = scanSql(text)
  const open = tokens[1] === '(' ? 1 : tokens[2] === '(' ? 2 : -1
  if (open === -1) return true
  const options = tokens.slice(open, tokens.indexOf(')', open))
  const form = options.indexOf('format')
  return form === -1 || /^['"]?text['"]?$/i.test(options[form + 1] ?? '')
}
