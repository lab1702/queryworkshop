/** Switches of a query window to another database, for the tests that answer for the engine. */
import type { SwitchResult } from '../../src/renderer/src/switches'

/** A switch whose answer the test gives when it likes, and which says whether it was sent. */
export function heldSwitch(): { send: () => Promise<SwitchResult>; sent: () => boolean; answer(result: SwitchResult): void } {
  let sent = false
  let answer: (result: SwitchResult) => void = () => undefined
  const answered = new Promise<SwitchResult>((resolve) => (answer = resolve))
  return {
    send: () => {
      sent = true
      return answered
    },
    sent: () => sent,
    answer: (result) => answer(result)
  }
}

/** Lets every promise that can settle do so. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
