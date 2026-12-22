import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EngineSession } from '../src/engine/session'

let session: EngineSession

beforeAll(async () => {
  session = await EngineSession.open(':memory:')
})

afterAll(() => session.close())

const SAMPLES = [
  'select a,b, count(*) as n from t where a>1 and b in (1,2,3) group by all order by n desc limit 10',
  "create table t(a int, b varchar); insert into t values (1,'x'),(2,null); select * from t",
  "with x as (select 1 as a), y as (select 2 as b) select x.a, y.b, case when x.a>1 then 'big' else 'small' end as size, row_number() over (partition by x.a order by y.b) rn from x left join y on x.a=y.b where exists (select 1 from t where t.a=x.a)",
  'select first_name, last_name, email_address, phone_number, street_address, city, state, postal_code, country, date_of_birth from customers',
  '-- header\nselect a, /* inline */ b -- trailing\nfrom t; -- end',
  'from t select a where a>1; pivot t on a using sum(b); select * exclude (a) replace (b+1 as b) from t qualify row_number() over () = 1'
]

describe('EngineSession.format', () => {
  it('formats a statement the way DuckDB does', async () => {
    expect(await session.format(SAMPLES[0])).toEqual({
      sql: 'SELECT a, b, count(*) AS n\nFROM t\nWHERE a > 1 AND b IN (1, 2, 3)\nGROUP BY ALL\nORDER BY n DESC\nLIMIT 10',
      problems: []
    })
  })

  it('is stable: formatting formatted SQL changes nothing', async () => {
    for (const sample of SAMPLES) {
      const once = await session.format(sample)
      expect(once.problems).toEqual([])
      expect((await session.format(once.sql)).sql).toBe(once.sql)
    }
  })

  it('keeps GO lines in place and formats each batch on its own', async () => {
    const result = await session.format('select 1 as a\nGO\nselect 2 as b\n  go -- next\nselect 3')
    expect(result).toEqual({ sql: 'SELECT 1 AS a\nGO\nSELECT 2 AS b\n  go -- next\nSELECT 3', problems: [] })
  })

  it('leaves a batch with a syntax error untouched and says why', async () => {
    const result = await session.format('select 1 as a\nGO\nselec 1 from\nGO\nselect 3 as c')
    expect(result.sql).toBe('SELECT 1 AS a\nGO\nselec 1 from\nGO\nSELECT 3 AS c')
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toMatchObject({ where: 'Batch starting at line 3: ', place: { line: 3, column: 1 } })
    expect(result.problems[0].text).toContain('Parser Error: syntax error')
  })

  it('returns an unparseable script unchanged', async () => {
    const result = await session.format("select 'unterminated from t")
    expect(result.sql).toBe("select 'unterminated from t")
    expect(result.problems).toHaveLength(1)
  })

  it('leaves comment-only and empty scripts alone', async () => {
    expect(await session.format('-- just a note\nGO\n')).toEqual({ sql: '-- just a note\nGO\n', problems: [] })
    expect(await session.format('')).toEqual({ sql: '', problems: [] })
  })

  it('keeps the newline at the end of the file', async () => {
    expect((await session.format('select 1;\n')).sql).toBe('SELECT 1;\n')
    expect((await session.format('select 1;')).sql).toBe('SELECT 1;')
  })

  it('does not disturb strings that look like separators', async () => {
    const result = await session.format("select $$a\nGO\nb$$ as x")
    expect(result.problems).toEqual([])
    expect(result.sql).toContain('$$a\nGO\nb$$')
  })

  it('refuses a result in which a name would become a GO separator', async () => {
    const sql =
      'select customer_identifier, order_identifier, shipping_address_line, billing_address_line, total_amount_due, go from shipments'
    const result = await session.format(sql)
    expect(result.sql).toBe(sql)
    expect(result.problems[0].text).toContain('batch separator')
    // Quoted, as the message suggests, it formats.
    const quoted = await session.format(sql.replace(', go ', ', "go" '))
    expect(quoted.problems).toEqual([])
    expect(quoted.sql).toContain('    "go"\nFROM shipments')
  })

  it('refuses a result in which two tokens would be fused', async () => {
    // `1.` aliased e3 is the value 1; `1.e3` is the value 1000.
    const result = await session.format('select 5 as a, 1.\n  e3')
    expect(result.sql).toBe('select 5 as a, 1.\n  e3')
    expect(result.problems[0].text).toContain('more than the layout')
  })

  it('refuses a result in which a string continued on the next line would stop being one', async () => {
    // DuckDB reads two strings as one only across a line break, which its formatter takes out.
    const sql = "select 'line one '\n  'line two' as s"
    const result = await session.format(sql)
    expect(result.sql).toBe(sql)
    expect(result.problems[0].text).toContain('more than the layout')
    // With a comment between them the formatter keeps the line break, and the SQL its meaning.
    const kept = await session.format("select 'a' -- why\n  'b' as s")
    expect(kept.problems).toEqual([])
    expect(kept.sql).toMatch(/'a' -- why\n\s*'b'/)
  })

  it('can run while a query is executing in a tab', async () => {
    // A query that runs for longer than a test may: were formatting to wait for it, this would time out.
    let finished = false
    const running = session
      .run(
        { type: 'run', tabId: 'busy', runId: 'r', sql: 'select count(*) from range(10000000000) t(i) where i % 7 = 3' },
        () => undefined
      )
      .then(() => (finished = true))
    try {
      // Long enough for the query to have reached DuckDB.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect((await session.format('select 1')).sql).toBe('SELECT 1')
      expect(finished).toBe(false)
    } finally {
      session.cancel('busy', 'r')
      await running
    }
  })
})

/** The installed DuckDB CLI, if it is the same version as the bundled library. */
function matchingCli(): string | null {
  try {
    const version = execFileSync('duckdb', ['-no-agent', '--version'], { encoding: 'utf8' }).trim().split(/\s+/)[0]
    return version === session.duckdbVersion ? 'duckdb' : null
  } catch {
    return null
  }
}

describe('parity with the DuckDB CLI', () => {
  it('produces exactly what the installed CLI of the same version produces', async (context) => {
    const cli = matchingCli()
    if (!cli) return context.skip()

    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-format-'))
    try {
      for (const [index, sample] of SAMPLES.entries()) {
        const file = join(dir, `sample${index}.sql`).replaceAll('\\', '/')
        writeFileSync(file, sample)
        const query = `select duckdb_format_sql(content) from read_text('${file}')`
        const fromCli = execFileSync(cli, ['-no-agent', '-noheader', '-list', '-c', query], { encoding: 'utf8' })
        const ours = await session.format(sample)
        expect(ours.sql).toBe(fromCli.replace(/\r\n/g, '\n').replace(/\n$/, ''))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
