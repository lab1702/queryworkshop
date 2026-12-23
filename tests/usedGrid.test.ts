// @vitest-environment happy-dom
// Of several results, the one whose grid was used last in a query window: it stays that one in the next run, and
// while other query windows are used.
import { afterEach, describe, expect, it } from 'vitest'
import type { StartedPage } from './helpers/page'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const start = async () => {
  const saved: unknown[] = []
  const app = await startPage({
    main: {
      startExport: async (_name, which) => {
        saved.push(which ?? null)
        return null
      }
    }
  })
  return { app, saved }
}

/** Brings one result of the run under way, with one row of `value`. */
const bring = async (app: StartedPage, resultId: number, value: number): Promise<void> => {
  const { tabId, runId } = app.runs().at(-1)!
  const columns = [{ name: 'a', type: 'INTEGER', align: 'right' as const }]
  await app.say({ type: 'resultStart', tabId, runId, resultId, columns })
  await app.say({ type: 'rows', tabId, runId, resultId, rows: [[value]] })
  await app.say({ type: 'resultEnd', tabId, runId, resultId, rowCount: 1, truncated: false })
}
const run = async (app: StartedPage, ...values: number[]): Promise<void> => {
  await app.command('execute')
  for (const [place, value] of values.entries()) await bring(app, place, value)
  await app.end()
}
const grids = (app: StartedPage): HTMLElement[] => [...app.host.querySelectorAll<HTMLElement>('.grid')]
const focused = (app: StartedPage): number => grids(app).indexOf(document.activeElement as HTMLElement)
const rowCount = (app: StartedPage): string => app.one('.status-item.is-rows').textContent!

describe('the result used last', () => {
  it('is saved, and has the keyboard, after the script is run again', async () => {
    const { app, saved } = await start()
    await run(app, 1, 2, 3)
    grids(app)[1].focus()
    await app.command('execute')
    // The first result comes first. The keyboard waits for its own, and is not put in the wrong one meanwhile.
    await bring(app, 0, 1)
    expect(document.activeElement).toBe(app.one('.pane-tab.is-active'))
    await bring(app, 1, 2)
    expect(focused(app)).toBe(1)
    await bring(app, 2, 3)
    await app.end()
    expect(focused(app)).toBe(1)
    expect(rowCount(app)).toBe('Result 2: 1 row, 3 in all rows')
    await app.command('saveResults')
    expect(saved).toEqual([{ number: 2, count: 3 }])
  })

  it('gives way to the first when the next run has none in its place', async () => {
    const { app, saved } = await start()
    await run(app, 1, 2, 3)
    grids(app)[2].focus()
    await app.command('execute')
    await bring(app, 0, 1)
    await bring(app, 1, 2)
    expect(focused(app)).toBe(-1)
    await app.end()
    expect(focused(app)).toBe(0)
    await app.command('saveResults')
    expect(saved).toEqual([{ number: 1, count: 2 }])
  })

  it('leaves the keyboard in the editor, and is still the one saved', async () => {
    const { app, saved } = await start()
    await run(app, 1, 2)
    grids(app)[1].focus()
    app.editor.handle.focus()
    await run(app, 1, 2)
    expect(document.activeElement).toBe(app.one('.fake-editor'))
    await app.command('saveResults')
    expect(saved).toEqual([{ number: 2, count: 2 }])
  })

  it('is that of its own query window after a grid was used in another', async () => {
    const { app, saved } = await start()
    const first = app.active()
    await run(app, 1, 2, 3)
    grids(app)[1].focus()
    await settle()
    await app.command('newQuery')
    await run(app, 9)
    grids(app)[0].focus()
    await app.goTo(first)
    expect(rowCount(app)).toBe('Result 2: 1 row, 3 in all rows')
    await app.command('saveResults')
    expect(saved).toEqual([{ number: 2, count: 3 }])
  })
})
