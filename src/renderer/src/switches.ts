/**
 * How a switch of a query window's database ended: the database it is in now, or why it did not
 * move, or that it was never sent because the window was closed first.
 */
export type SwitchResult = { name: string } | { error: string } | { closed: true }

/** What the switches of a query window that something waited for came to, once none is pending. */
export interface SwitchesSettled {
  /**
   * True when the last of them failed, which the user has been told of: the window is not in the
   * database chosen last. One that failed before a later one was made does not count.
   */
  failed: boolean
  /** The database the last of them that succeeded put the window in. Undefined when none did. */
  name?: string
}

export interface DatabaseSwitches {
  /**
   * Switches a query window's database by `send`, after the switches of the window asked for
   * before it, and counts it pending until it is over. Resolves to how it ended; never rejects.
   */
  begin(tabId: string, database: string, send: () => Promise<SwitchResult>): Promise<SwitchResult>
  /** Whether a switch of the window is pending. */
  pending(tabId: string): boolean
  /** The database last chosen for the window while a switch of it is pending, or undefined. */
  chosen(tabId: string): string | undefined
  /**
   * Resolves once no switch of the window is pending, also those begun while this waits, to what
   * they came to. At once when none is pending.
   */
  settled(tabId: string): Promise<SwitchesSettled>
  /**
   * Notes that a database is to be chosen for the window later, as when a file being opened is to
   * put it in its database once it is open, and returns a mark of that choice for `chosenSince`.
   */
  mark(tabId: string): number
  /**
   * Whether a database has been chosen for the window since `mark` gave `marked`: a switch of it
   * begun, or another mark taken. A move that was decided on then is not to be made, for the
   * database chosen last is the one the window is to end in.
   */
  chosenSince(tabId: string, marked: number): boolean
  /**
   * For a window being closed: its switches not sent yet are never sent, and resolve to
   * `{ closed: true }`. Neither are those begun for it while one sent before is still pending.
   * The engine drops the window's connection as it closes it, and a switch that came after that
   * would make it a new one, which nothing would drop.
   */
  close(tabId: string): void
}

/**
 * The database switches of the query windows that the engine has not answered yet. The engine
 * makes a switch in turn with its other work on databases, such as opening a large file for
 * another window, so the answer can take seconds. A window's switches are sent one at a time, in
 * the order they were chosen, so the window ends in the database chosen last. `onChange` is told
 * that database as each switch begins, and null once none of the window's is pending.
 */
export function databaseSwitches(onChange: (tabId: string, chosen: string | null) => void): DatabaseSwitches {
  interface Pending {
    count: number
    chosen: string
    /** The last switch sent, which the next one waits for. */
    last: Promise<unknown>
    settled: SwitchesSettled
    waiting: ((settled: SwitchesSettled) => void)[]
    /** Set when the window is being closed: nothing more is sent for it. */
    closed: boolean
  }
  const windows = new Map<string, Pending>()
  /** How many times a database has been chosen for each window, its switches and its marks. */
  const choices = new Map<string, number>()
  const choose = (tabId: string): number => {
    const count = (choices.get(tabId) ?? 0) + 1
    choices.set(tabId, count)
    return count
  }
  return {
    begin(tabId, database, send) {
      choose(tabId)
      let entry = windows.get(tabId)
      if (!entry) {
        entry = { count: 0, chosen: database, last: Promise.resolve(), settled: { failed: false }, waiting: [], closed: false }
        windows.set(tabId, entry)
      }
      const own = entry
      own.count++
      own.chosen = database
      onChange(tabId, database)
      const turn = own.last
        .then((): Promise<SwitchResult> | SwitchResult => (own.closed ? { closed: true } : send()))
        .catch((error: unknown): SwitchResult => ({ error: error instanceof Error ? error.message : String(error) }))
      own.last = turn
      return turn.then((result) => {
        // They end in the order they were made, so this says how the last one to end went.
        if ('error' in result) own.settled.failed = true
        else if ('name' in result) own.settled = { failed: false, name: result.name }
        if (--own.count === 0) {
          // Gone with the last of them, so a window that was closed meanwhile leaves nothing behind.
          windows.delete(tabId)
          onChange(tabId, null)
          for (const resolve of own.waiting.splice(0)) resolve(own.settled)
        }
        return result
      })
    },
    pending: (tabId) => windows.has(tabId),
    chosen: (tabId) => windows.get(tabId)?.chosen,
    settled(tabId) {
      const entry = windows.get(tabId)
      if (!entry) return Promise.resolve({ failed: false })
      return new Promise((resolve) => entry.waiting.push(resolve))
    },
    mark: choose,
    chosenSince: (tabId, marked) => choices.get(tabId) !== marked,
    close(tabId) {
      const entry = windows.get(tabId)
      if (entry) entry.closed = true
      // Nothing is to be moved into a database any more: a mark taken before reads as one chosen since.
      choices.delete(tabId)
    }
  }
}
