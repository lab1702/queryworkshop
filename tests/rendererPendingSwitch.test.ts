// A database chosen in a query window's dropdown, and F5 pressed before the engine has made the
// window's switch to it, which it does in turn with its other work on databases: the run waits
// for the switch, and runs where the window ended up. A file being opened for the window looks at what was chosen since.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AttachResult } from '../src/shared/protocol'
import { attachNotice } from '../src/renderer/src/databaseOpening'
import { StatusBar } from '../src/renderer/src/components/StatusBar'
import { initialState } from '../src/renderer/src/state/storage'
import type { Notice, QueryTab } from '../src/renderer/src/state/model'
import { databaseSwitches } from '../src/renderer/src/switches'
import { runButtons } from '../src/renderer/src/toolbar'
import { heldSwitch, settle } from './helpers/switches'

describe('the database switches of a query window', () => {
  it('are pending until the engine answers, with the database chosen shown meanwhile', async () => {
    const told: [string, string | null][] = []
    const switches = databaseSwitches((tabId, chosen) => told.push([tabId, chosen]))
    const shop = heldSwitch()
    const done = switches.begin('q', 'shop', shop.send)
    expect(switches.pending('q')).toBe(true)
    expect(switches.chosen('q')).toBe('shop')
    expect(switches.pending('other')).toBe(false)
    expect(told).toEqual([['q', 'shop']])
    shop.answer({ name: 'shop' })
    await expect(done).resolves.toEqual({ name: 'shop' })
    expect(switches.pending('q')).toBe(false)
    expect(switches.chosen('q')).toBeUndefined()
    expect(told).toEqual([['q', 'shop'], ['q', null]])
  })

  it('are sent one at a time, in the order chosen, so the window ends in the last one chosen', async () => {
    const told: (string | null)[] = []
    const switches = databaseSwitches((_tabId, chosen) => told.push(chosen))
    const shop = heldSwitch()
    const sales = heldSwitch()
    void switches.begin('q', 'shop', shop.send)
    const last = switches.begin('q', 'sales', sales.send)
    await settle()
    expect(shop.sent()).toBe(true)
    expect(sales.sent()).toBe(false)
    expect(switches.chosen('q')).toBe('sales')
    shop.answer({ name: 'shop' })
    await settle()
    expect(sales.sent()).toBe(true)
    expect(switches.pending('q')).toBe(true)
    sales.answer({ name: 'sales' })
    await expect(last).resolves.toEqual({ name: 'sales' })
    expect(told).toEqual(['shop', 'sales', null])
  })

  it('keep a run waiting for all of them, those chosen while it waits too', async () => {
    const switches = databaseSwitches(() => undefined)
    const shop = heldSwitch()
    const sales = heldSwitch()
    void switches.begin('q', 'shop', shop.send)
    let settled: unknown = null
    void switches.settled('q').then((outcome) => (settled = outcome))
    // Down, F5, Down: the second is chosen while the run waits.
    void switches.begin('q', 'sales', sales.send)
    shop.answer({ name: 'shop' })
    await settle()
    expect(settled).toBeNull()
    sales.answer({ name: 'sales' })
    await settle()
    expect(settled).toEqual({ failed: false, name: 'sales' })
  })

  it('say when one failed, and where the window is after those that did not', async () => {
    const switches = databaseSwitches(() => undefined)
    const shop = heldSwitch()
    const sales = heldSwitch()
    void switches.begin('q', 'shop', shop.send)
    void switches.begin('q', 'sales', sales.send)
    const settled = switches.settled('q')
    shop.answer({ name: 'shop' })
    sales.answer({ error: 'Catalog Error: no database "sales"' })
    await expect(settled).resolves.toEqual({ failed: true, name: 'shop' })
    // Over and done with: the next switch starts afresh.
    const later = heldSwitch()
    void switches.begin('q', 'later', later.send)
    const next = switches.settled('q')
    later.answer({ name: 'later' })
    await expect(next).resolves.toEqual({ failed: false, name: 'later' })
  })

  it('count only the last of them as failed: one that failed before a later one succeeded does not', async () => {
    const switches = databaseSwitches(() => undefined)
    const shop = heldSwitch()
    const sales = heldSwitch()
    void switches.begin('q', 'shop', shop.send)
    void switches.begin('q', 'sales', sales.send)
    // The first fails, which the user is told of, before F5 is pressed; the run waits for the second.
    shop.answer({ error: 'Catalog Error: no database "shop"' })
    await settle()
    expect(switches.pending('q')).toBe(true)
    const settled = switches.settled('q')
    sales.answer({ name: 'sales' })
    await expect(settled).resolves.toEqual({ failed: false, name: 'sales' })
    // And one that failed after one that succeeded, while a run waited, does count.
    const later = heldSwitch()
    const after = heldSwitch()
    void switches.begin('q', 'later', later.send)
    void switches.begin('q', 'after', after.send)
    const next = switches.settled('q')
    later.answer({ name: 'later' })
    after.answer({ error: 'Catalog Error: no database "after"' })
    await expect(next).resolves.toEqual({ failed: true, name: 'later' })
  })

  it('send nothing more for a window being closed, and leave nothing behind for it', async () => {
    const told: (string | null)[] = []
    const switches = databaseSwitches((_tabId, chosen) => told.push(chosen))
    const shop = heldSwitch()
    const sales = heldSwitch()
    const first = switches.begin('q', 'shop', shop.send)
    const second = switches.begin('q', 'sales', sales.send)
    const settled = switches.settled('q')
    await settle()
    expect(shop.sent()).toBe(true)
    switches.close('q')
    // One begun after the close, as a database file opening for the window might, is not sent either.
    const third = heldSwitch()
    const late = switches.begin('q', 'late', third.send)
    // The engine answers the one sent before the close; those after it are never sent.
    shop.answer({ name: 'shop' })
    await expect(first).resolves.toEqual({ name: 'shop' })
    await expect(second).resolves.toEqual({ closed: true })
    await expect(late).resolves.toEqual({ closed: true })
    expect(sales.sent() || third.sent()).toBe(false)
    await expect(settled).resolves.toEqual({ failed: false, name: 'shop' })
    expect(switches.pending('q')).toBe(false)
    expect(told).toEqual(['shop', 'sales', 'late', null])
    // Closing a window with no switch pending changes nothing for the others.
    switches.close('other')
    const other = heldSwitch()
    void switches.begin('other', 'shop', other.send)
    await settle()
    expect(other.sent()).toBe(true)
  })

  it('take a switch that throws for one that failed, and do not hold up the next', async () => {
    const switches = databaseSwitches(() => undefined)
    const broken = switches.begin('q', 'shop', () => Promise.reject(new Error('The database engine stopped unexpectedly.')))
    const sales = heldSwitch()
    const next = switches.begin('q', 'sales', sales.send)
    await expect(broken).resolves.toEqual({ error: 'The database engine stopped unexpectedly.' })
    await settle()
    expect(sales.sent()).toBe(true)
    sales.answer({ name: 'sales' })
    await expect(next).resolves.toEqual({ name: 'sales' })
  })

  it('are not waited for when there are none, and each window has its own', async () => {
    const switches = databaseSwitches(() => undefined)
    await expect(switches.settled('q')).resolves.toEqual({ failed: false })
    const shop = heldSwitch()
    void switches.begin('q', 'shop', shop.send)
    await expect(switches.settled('other')).resolves.toEqual({ failed: false })
    const sales = heldSwitch()
    void switches.begin('other', 'sales', sales.send)
    await settle()
    // Not behind the first window's switch.
    expect(sales.sent()).toBe(true)
    shop.answer({ name: 'shop' })
    sales.answer({ name: 'sales' })
    await settle()
    expect(switches.pending('q') || switches.pending('other')).toBe(false)
  })
})

describe('the choices of a query window\'s database', () => {
  it('are seen to have been made since a mark, whether a switch was begun or another mark taken', async () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    expect(switches.chosenSince('q', mark)).toBe(false)
    // A mark takes no switch, and leaves the window as it is.
    expect(switches.pending('q')).toBe(false)
    // A switch of another window is not a choice for this one.
    const other = heldSwitch()
    void switches.begin('other', 'sales', other.send)
    expect(switches.chosenSince('q', mark)).toBe(false)
    const sales = heldSwitch()
    void switches.begin('q', 'sales', sales.send)
    expect(switches.chosenSince('q', mark)).toBe(true)
    // Still so once the switch is over.
    sales.answer({ name: 'sales' })
    await settle()
    expect(switches.pending('q')).toBe(false)
    expect(switches.chosenSince('q', mark)).toBe(true)
    // Of two files opened for the window, the one asked for last is the one chosen.
    const first = switches.mark('q')
    const second = switches.mark('q')
    expect(switches.chosenSince('q', first)).toBe(true)
    expect(switches.chosenSince('q', second)).toBe(false)
  })

  it('are seen to have changed once the window is closed', () => {
    const switches = databaseSwitches(() => undefined)
    const mark = switches.mark('q')
    switches.close('q')
    expect(switches.chosenSince('q', mark)).toBe(true)
  })
})

describe('closing a query window while its database switches are pending', () => {
  it('says nothing of a database file opened meanwhile but that it is open', () => {
    const result: AttachResult = { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false, alreadyAttached: false }
    expect(attachNotice(result.path, result, { closed: true })).toEqual({ text: 'Opened "sales".', error: false })
  })
})

describe('the status bar while a run waits for a switch', () => {
  const bar = (notice: Notice | null, waitingFor?: string): string => {
    const state = initialState()
    return renderToStaticMarkup(
      createElement(StatusBar, { engine: state.engine, tab: state.tabs[0], notice, tabMovesFocus: false, waitingFor })
    )
  }

  it('says so for as long as it waits, over news that is only for a moment', () => {
    expect(bar(null, 'shop')).toContain('Waiting for this query window to switch to &quot;shop&quot;.')
    const formatted = bar({ text: 'Formatted.', detail: 'kept', error: false }, 'shop')
    expect(formatted).toContain('Waiting for this query window to switch to &quot;shop&quot;.')
    expect(formatted).not.toContain('Formatted.')
    expect(formatted).not.toContain('kept')
  })

  it('says a problem over it, such as a switch before the last one failing', () => {
    const failed = bar({ text: 'Could not switch to "memory": Catalog Error', error: true }, 'shop')
    expect(failed).toContain('Could not switch to &quot;memory&quot;')
    expect(failed).not.toContain('Waiting for')
  })

  it('says what it said before when no run waits', () => {
    expect(bar({ text: 'Formatted.', error: false })).toContain('Formatted.')
    expect(bar(null)).not.toContain('Waiting for')
  })
})

describe('the toolbar while a run waits for the query window\'s database switches', () => {
  const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...initialState().tabs[0], id: 'q', database: 'memory', ...changes })

  it('can cancel that run, and runs nothing more meanwhile', () => {
    expect(runButtons(tab(), true)).toEqual({ run: false, cancel: true })
  })

  it('is as it was otherwise: a run or a Parquet save can be cancelled, an idle window run', () => {
    expect(runButtons(tab(), false)).toEqual({ run: true, cancel: false })
    expect(runButtons(tab({ status: 'running', runId: 'r' }), false)).toEqual({ run: false, cancel: true })
    expect(runButtons(tab({ exporting: 'e' }), false)).toEqual({ run: false, cancel: true })
  })
})
