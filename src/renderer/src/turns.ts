/**
 * Runs the tasks given under one key one at a time, in the order they were
 * asked for; tasks under different keys do not wait for each other. A task
 * that fails does not hold up the ones behind it.
 */
export function inTurns<T>(): (key: string, task: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<unknown>>()
  return (key, task) => {
    const turn = (last.get(key) ?? Promise.resolve()).then(task, task)
    last.set(key, turn)
    const done = (): void => {
      if (last.get(key) === turn) last.delete(key)
    }
    turn.then(done, done)
    return turn
  }
}
