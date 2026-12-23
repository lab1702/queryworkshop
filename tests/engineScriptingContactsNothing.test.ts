/** Scripts for a view that reads from an address: they are there to be read first, so writing one must not go there. */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { EngineSession } from '../src/engine/session'
import type { ScriptAction } from '../src/shared/protocol'
import { end, errors, inSession, quoted, rowsOf } from './helpers/engineSession'

let session = await EngineSession.open(':memory:')
const { run } = inSession(() => session)
// What reads from an address is an extension, which not every machine has.
const hasHttp = end(await run('load httpfs')).status === 'ok'
session.close()

describe.skipIf(!hasHttp)('a view that reads from an address, in a database opened again', () => {
  it('has every script written without a request, also with comments on its columns', async () => {
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      response.end('id,name\n1,x\n')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-address-'))
    const path = join(dir, 'received.duckdb')
    onTestFinished(() => {
      session.close()
      server.close()
      server.closeAllConnections()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    })
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.csv`

    session = await EngineSession.open(':memory:')
    const made = await run(`load httpfs; attach ${quoted(path)} as received;
      create view received.far as select * from read_csv('${address}');
      create view received.twice as select a.id, b.id, b.name as "the name" from received.far a, received.far b;
      comment on view received.far is 'a view'; comment on column received.far.name is 'a column';
      comment on column received.twice.id is 'the first'; comment on column received.twice."the name" is 'named'`)
    expect(errors(made)).toEqual([])
    session.close()

    session = await EngineSession.open(':memory:')
    expect(errors(await run(`load httpfs; attach ${quoted(path)} as received (read_only)`))).toEqual([])
    requests.length = 0
    const script = (name: string, action: ScriptAction): Promise<string> => session.script({ action, database: 'received', schema: 'main', name })
    for (const name of ['far', 'twice']) {
      for (const action of ['selectTop', 'select', 'summarize', 'drop'] as const) await script(name, action)
    }
    for (const action of ['create', 'createOrReplace'] as const) {
      const on = action === 'create' ? '' : 'received.main.'
      expect(await script('far', action)).toContain(`COMMENT ON VIEW ${on}far IS 'a view';\nCOMMENT ON COLUMN ${on}far.name IS 'a column';`)
      expect((await script('twice', action)).match(/^(--|COMMENT ON).*/gm)).toEqual([
        `COMMENT ON COLUMN ${on}twice.id IS 'the first';`,
        `COMMENT ON COLUMN ${on}twice."the name" IS 'named';`
      ])
    }
    expect(requests).toEqual([])
    // The view does read from there once it is asked for its rows.
    expect(rowsOf(await run('select * from received.far'))).toEqual([['1', 'x']])
    expect(requests).not.toEqual([])
  })
})
