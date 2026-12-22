/** The main process's module for the files results are saved to, as each run of the app has it. */
import { vi } from 'vitest'

export type ExportFiles = typeof import('../../src/main/exportFiles')

/** The module afresh, as the list of unfinished files and what is under way are kept in it. */
export async function freshExports(): Promise<ExportFiles> {
  vi.resetModules()
  return import('../../src/main/exportFiles')
}
