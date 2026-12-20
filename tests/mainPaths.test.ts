import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { launchFiles, saveDialogPath } from '../src/main/paths'

const dir = mkdtempSync(join(tmpdir(), 'querywright-paths-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

for (const name of ['report.sql', 'shop.duckdb', 'data.csv', 'notes.txt']) writeFileSync(join(dir, name), '')
mkdirSync(join(dir, 'folder.sql'))
mkdirSync(join(dir, 'sub'))
writeFileSync(join(dir, 'sub', 'inner.sql'), '')

describe('launchFiles', () => {
  it('finds the script and database files, by full path or relative to where the app was started', async () => {
    expect(await launchFiles([join(dir, 'shop.duckdb'), 'report.sql', join('sub', 'inner.sql')], dir)).toEqual([
      join(dir, 'shop.duckdb'),
      join(dir, 'report.sql'),
      join(dir, 'sub', 'inner.sql')
    ])
  })

  it('puts the databases first, so that a script given with one opens in it', async () => {
    expect(await launchFiles(['report.sql', 'shop.duckdb', join('sub', 'inner.sql')], dir)).toEqual([
      join(dir, 'shop.duckdb'),
      join(dir, 'report.sql'),
      join(dir, 'sub', 'inner.sql')
    ])
  })

  it('leaves out switches, folders, files that are not there and files of other kinds', async () => {
    const args = ['--inspect=0', '--user-data-dir=x.sql', '.', dir, '', 'gone.sql', 'folder.sql', 'data.csv', 'notes.txt', 'report.sql']
    expect(await launchFiles(args, dir)).toEqual([join(dir, 'report.sql')])
  })

  it('names a file once however often it is given', async () => {
    expect(await launchFiles(['report.sql', join(dir, 'report.sql')], dir)).toEqual([join(dir, 'report.sql')])
  })

  it('finds nothing when there is nothing', async () => {
    expect(await launchFiles([], dir)).toEqual([])
  })
})

describe('saveDialogPath', () => {
  it('starts in the folder of a file that is given by its full path', () => {
    expect(saveDialogPath(join(dir, 'report.sql'), 'query.sql')).toBe(join(dir, 'report.sql'))
  })

  it('takes only the name from anything else, so the system chooses the folder', () => {
    expect(saveDialogPath('SQLQuery1.sql', 'query.sql')).toBe('SQLQuery1.sql')
    expect(saveDialogPath('sub/inner.sql', 'query.sql')).toBe('inner.sql')
  })

  it('falls back when the page gives no name', () => {
    expect(saveDialogPath(undefined, 'query.sql')).toBe('query.sql')
    expect(saveDialogPath(42, 'results.csv')).toBe('results.csv')
  })
})
