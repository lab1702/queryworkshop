/** The tokens of SQL with their places, for what cuts a piece out of a text or says where in it something is. */
import { scanSql } from '../shared/tokens'

export interface PlacedTokens {
  tokens: string[]
  /** Where in the text each token begins. */
  starts: number[]
}

export function scanPlaced(sql: string): PlacedTokens {
  const starts: number[] = []
  return { tokens: scanSql(sql, starts).tokens, starts }
}
