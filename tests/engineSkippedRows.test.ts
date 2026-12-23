/** The rows DuckDB leaves out at the start of a CSV file, told from a title or comments, which are rightly left out. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'
import { previewStatement } from '../src/shared/files'
import type { SkippedRows } from '../src/shared/protocol'
import { end, inSession, profiled, quoted, rowsOf } from './helpers/engineSession'

let session: EngineSession
let dir: string
const { run } = inSession(() => session)

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-skipped-'))
})
afterAll(() => {
  session.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

const made = (name: string, content: string | Buffer): string => {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}
const skipped = (content: string): Promise<SkippedRows> => session.skippedRows(made('file.csv', content))

const LAST_TOO_LONG = 'id,name,city\n1,Ann,Oslo\n2,Bob,Rome\n3,Cy,Paris,extra\n'

describe('the rows left out at the start of a CSV file', () => {
  it('are counted where the last ones are too long, and the query offered keeps them', async () => {
    const path = made('long.csv', LAST_TOO_LONG)
    // What the preview shows of it.
    expect(rowsOf(await run(previewStatement(path)!))).toHaveLength(1)
    expect(await session.skippedRows(path)).toEqual({ rows: 3, header: false })
    expect(rowsOf(await run(previewStatement(path, ['null_padding = true'])!)).map((row) => row[1])).toEqual(['Ann', 'Bob', 'Cy'])
    expect(await skipped('id;name\n1;Ann\n2;Bob\n3;Cy;x\n4;Di;x\n')).toEqual({ rows: 3, header: false })
  })

  it('are counted in a file whose name is a pattern, and in a compressed one', async () => {
    expect(await session.skippedRows(made("it's [1].csv", LAST_TOO_LONG))).toMatchObject({ rows: 3 })
    expect(await session.skippedRows(made('long.csv.gz', gzipSync(LAST_TOO_LONG)))).toMatchObject({ rows: 3 })
  })

  it('are none where a title or comments come before the rows, or nothing does', async () => {
    const table = 'id,name,city\n1,Ann,Oslo\n2,Bob,Rome\n'
    for (const before of ['', 'Sales report\n\n', 'Sales report\nMade by Ann, in Oslo\n\n', '# made by a program\n# on Monday\n']) {
      expect(await skipped(before + table), before).toMatchObject({ rows: 0 })
    }
    // Also where the names of the columns look like any other row.
    expect(await skipped('Contacts\n1,Ann\n2,Bob\n')).toMatchObject({ rows: 0 })
  })

  it('are counted where the letters in them are not in UTF-8, which DuckDB does not say of rows it leaves out', async () => {
    for (const letter of [0xfc, 0x80]) {
      const text = 'id,name\n1,M~ller\n2,M~ller\n3,Meyer\n4,Meyer,Berlin\n'
      const content = Buffer.from([...text].map((character) => (character === '~' ? letter : character.charCodeAt(0))))
      expect(await session.skippedRows(made('letters.csv', content))).toMatchObject({ rows: 4, header: false })
    }
  })

  it('are noted where they are a title, and so is a first row that may be one of values', async () => {
    expect((await skipped('Sales report\n\nid,name\n1,Ann\n')).notes).toEqual(['DuckDB left out what is above the names of the columns, as a title: 1 line.'])
    const [note] = (await skipped('Ann,Oslo\nBob,Rome\n')).notes!
    expect(note).toMatch(/^DuckDB took the first line for the names of the columns, and not for a row\./)
    expect((await skipped('id,name\n1,Ann\n')).notes).toBeUndefined()
  })

  it('are looked for without touching what a query window has open or was writing', async () => {
    const path = made('long.csv', LAST_TOO_LONG)
    const profile = join(dir, 'profile.json')
    await run(`pragma enable_profiling = 'json'; set profiling_output = ${quoted(profile)}; begin; create table t(a int); select 42 as mine`)
    const before = profiled(profile)
    expect(await session.skippedRows(path)).toMatchObject({ rows: 3 })
    expect(profiled(profile)).toBe(before)
    expect(await session.openTransaction('tab')).toBe(true)
    expect(end(await run('rollback')).status).toBe('ok')
  })
})
