/** Folders to save files in, which are removed once the tests of a file are done. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

/** A temporary folder, and what makes a new one in it: one for each test, so what is left in it is that test's doing. */
export function temporaryFolders(name: string): { dir: string; folder: () => string } {
  const dir = mkdtempSync(join(tmpdir(), `queryworkshop-${name}-`))
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  let folders = 0
  const folder = (): string => {
    const path = join(dir, String(++folders))
    mkdirSync(path)
    return path
  }
  return { dir, folder }
}

/** Whether this user may make links; on Windows not everybody may. */
export const links = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-links-'))
  try {
    symlinkSync(join(dir, 'nowhere'), join(dir, 'probe-link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()
