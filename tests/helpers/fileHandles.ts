/** Disks that fail or are slow, for tests of what is written to files. */
import { open } from 'node:fs/promises'

export interface Handle {
  write: (...args: unknown[]) => Promise<{ bytesWritten: number }>
  sync(): Promise<void>
  stat: (...args: unknown[]) => Promise<unknown>
}

/**
 * What every open file has its methods from, to be watched or made to fail or to wait. Node does not
 * export it, so it is taken from a file that is open: any that is there.
 */
export async function handlePrototype(path = __filename): Promise<Handle> {
  const handle = await open(path, 'r')
  const prototype = Object.getPrototypeOf(handle) as Handle
  await handle.close()
  return prototype
}

/** What a write to a full disk gives. */
export const full = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
