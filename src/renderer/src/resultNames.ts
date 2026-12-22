/** Which of several results one is, as its grid, the save dialog and the status bar have it. */
import type { ResultNumber } from '../../shared/protocol'

/**
 * The place of a result among those of its run, or undefined for the only one. How many there will be is known once the
 * run is over: until then it would be another number for every one of them with each that comes.
 */
export function resultNumber(index: number, count: number, running: boolean): ResultNumber | undefined {
  if (index === -1 || count === 1) return undefined
  return running ? { number: index + 1 } : { number: index + 1, count }
}
