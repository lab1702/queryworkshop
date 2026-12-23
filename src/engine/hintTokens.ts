/** The place of an error in a script as the hints look at it, and what they ask of the tokens there. */

/** An error at a character of the script, with the tokens on both sides of that place. */
export interface At {
  error: string
  sql: string
  at: number
  before: string[]
  after: string[]
}

/** The tokens of the statement that the last of `tokens` is in. */
export const ofStatement = (tokens: string[]): string[] => tokens.slice(tokens.lastIndexOf(';') + 1)

export const isName = (token: string | undefined): boolean => token !== undefined && token !== 'from' && /^(?:["`]|[\p{L}_])/u.test(token)

/** How many arguments a call has whose name is the first of `tokens`, or null where its bracket does not end. */
export function argumentCount(tokens: string[]): number | null {
  let depth = 0
  let commas = 0
  for (const [index, token] of tokens.slice(1).entries()) {
    if (token === '(' || token === '[' || token === '{') depth++
    else if (token === ')' || token === ']' || token === '}') depth--
    else if (token === ',' && depth === 1) commas++
    if (depth === 0) return index === 1 ? 0 : commas + 1
  }
  return null
}
