// A database chosen in a query window's dropdown, and F5 pressed before the engine has made the
// window's switch to it, which it does in turn with its other work on databases: the run waits
// for the switch, and runs where the window ended up.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AttachResult } from '../src/shared/protocol'
import { StatusBar } from '../src/renderer/src/components/StatusBar'
import { initialState } from '../src/renderer/src/state'
import type { Notice } from '../src/renderer/src/state'
import { databaseSwitches } from '../src/renderer/src/switches'
import type { SwitchResult } from '../src/renderer/src/switches'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))

// Read with LF line ends, as a Windows checkout may have CRLF, which the patterns below do not expect.
const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const appSource = source('../src/renderer/src/App.tsx')
const part = (pattern: RegExp, text = appSource): string => pattern.exec(text)?.[0] ?? ''

/** A switch whose answer the test gives when it likes, and which says whether it was sent. */
function heldSwitch(): { send: () => Promise<SwitchResult>; sent: () => boolean; answer(result: SwitchResult): void } {
  let sent = false
  let answer: (result: SwitchResult) => void = () => undefined
  const answered = new Promise<SwitchResult>((resolve) => (answer = resolve))
  return {
    send: () => {
      sent = true
      return answered
    },
    sent: () => sent,
    answer: (result) => answer(result)
  }
}

/** Lets every promise that can settle do so. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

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

describe('every move of a query window to another database', () => {
  it('goes through the switches, the dropdown and a database file just opened alike', () => {
    const using = part(/const useTabDatabase = [\s\S]*?\n {2}\}\n/)
    // With the mark of the request a file was opened for, when it is for one.
    expect(using).toMatch(/return switches\.current\.begin\(tabId, database, send, opened\?\.mark\)/)
    expect(using).toMatch(/engine\.request<string>\(\{ type: 'useDatabase', tabId, database \}\)/)
    expect(appSource.match(/type: 'useDatabase'/g)).toHaveLength(1)
    const switching = part(/const switchDatabase = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(switching).toMatch(/await useTabDatabase\(tabId, database\)/)
    // Only one that failed is said: not one never sent because the window was closed first.
    expect(switching).toMatch(/if \('error' in result\) failed\(`Could not switch to "\$\{database\}"`, result\.error\)/)
    const attaching = part(/const attachDatabase = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(attaching).toMatch(/await useTabDatabase\(tab\.id, result\.name, \{ file: result\.path, mark \}\)/)
  })

  it('shows the database chosen in the dropdown while it is pending, which stays open to the keys', () => {
    expect(appSource).toMatch(/switching\.get\(activeTab\.id\) \?\? activeTab\.database/)
    const box = part(/<select\s+className="database-box"[\s\S]*?>\n/)
    expect(box).toMatch(/value=\{databaseBox\.value\}/)
    expect(box).toMatch(/disabled=\{running\}/)
    expect(box).not.toMatch(/disabled=\{[^}]*(switching|pending)/)
    expect(appSource).toMatch(/if \(chosen === null\) next\.delete\(tabId\)\s*else next\.set\(tabId, chosen\)/)
  })
})

describe('F5 or Ctrl+L just after a database is chosen', () => {
  const running = part(/case 'execute':\n\s*case 'estimatedPlan': \{[\s\S]*?\n {8}\}\n/)

  it('runs at once when no switch is pending', () => {
    expect(running).toMatch(/if \(!switches\.current\.pending\(tab\.id\)\) \{\s*startRun\(tab, script, plan, tab\.database\)\s*break\s*\}/)
  })

  it('waits for the switches, then runs the text it was given where the window ended up', () => {
    expect(running).toMatch(/const script = editorRef\.current\?\.getRunText\(\)[\s\S]*switches\.current\.settled\(tab\.id\)\.then\(/)
    expect(running).toMatch(/const now = stateRef\.current\.tabs\.find\(\(t\) => t\.id === tab\.id\)/)
    expect(running).toMatch(/startRun\(now, script, plan, name \?\? now\.database\)/)
  })

  it('has the status bar say it waits for as long as it does, and not by a notice that goes', () => {
    expect(running).toMatch(/setWaitingRun\(tab\.id, waiting\)\s*dispatch\(\{ type: 'notice', notice: null \}\)/)
    expect(running).not.toMatch(/Waiting for this query window/)
    expect(appSource).toMatch(/waitingFor=\{waitingTabs\.has\(activeTab\.id\) \? switching\.get\(activeTab\.id\) : undefined\}/)
    const noting = part(/const setWaitingRun = [\s\S]*?\n {2}\}\n/)
    expect(noting).toMatch(/setWaitingTabs\(new Set\(waitingRuns\.current\.keys\(\)\)\)/)
  })

  it('does not run after the last switch failed, nor in a window closed, being closed or busy, which is said', () => {
    expect(running).toMatch(
      /if \(waitingRuns\.current\.get\(tab\.id\) !== waiting\) return\s*setWaitingRun\(tab\.id, null\)\s*\/\/[^\n]*\n[^\n]*\n\s*if \(failed\) return/
    )
    expect(running).toMatch(/if \(!now\) return/)
    expect(running).toMatch(
      /const why = closing\.current\.has\(now\.id\) \? 'being closed' : now\.status === 'running' \|\| now\.exporting \? 'busy' : null/
    )
    expect(running).toMatch(/if \(why\) \{\s*const text = `The query was not run: [^`]*`\s*dispatch\(\{ type: 'notice', notice: \{ text, error: true \} \}\)\s*return\s*\}/)
  })

  it('sends one run however often it is pressed while it waits, and Alt+Break calls it off', () => {
    expect(running).toMatch(/if \(tab\.status === 'running' \|\| tab\.exporting \|\| waitingRuns\.current\.has\(tab\.id\)\) return/)
    const cancelling = part(/case 'cancel':[\s\S]*?\n {10}break\n/)
    expect(cancelling).toMatch(/else if \(waitingRuns\.current\.has\(tab\.id\)\) \{\s*setWaitingRun\(tab\.id, null\)/)
  })

  it('is the only way a run is sent in a window that already is, with the database it is given', () => {
    // The other run is of a new window, made with the database it is to run in.
    expect(appSource.match(/engine\.send\(\{ type: 'run'/g)).toHaveLength(2)
    expect(part(/const startRun = [\s\S]*?\n {2}\}\n/)).toMatch(/engine\.send\(\{ type: 'run', tabId: tab\.id, runId, sql, database, file, pieces, plan \}\)/)
    expect(part(/const openQueryWindow = useCallback\([\s\S]*?\n {2}\}, \[\]\)/)).toMatch(/dispatch\(\{ type: 'newTab', id, database \}\)/)
    expect(appSource).not.toMatch(/database: tab\.database/)
  })
})

describe('what else runs in a query window or takes its database', () => {
  it('saves results as Parquet in the database a pending switch leaves the window in', () => {
    const saving = part(/const saveParquet = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(saving).toMatch(
      /if \(switches\.current\.pending\(tab\.id\)\) \{\s*moved = \(await switches\.current\.settled\(tab\.id\)\)\.name\s*tab = found\(\)\s*if \(!tab\) return problem\(/
    )
    // Looked at after the wait: the window may have started something else meanwhile.
    expect(saving).toMatch(/tab = found\(\)[\s\S]*if \(tab\.status === 'running' \|\| tab\.exporting\) \{/)
    expect(saving).toMatch(/database: moved \?\? tab\.database/)
  })

  it('previews dropped data files in the database a pending switch leaves the active window in', () => {
    const opening = part(/const openFiles = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(opening).toMatch(
      /const moved = switches\.current\.pending\(activeId\) \? \(await switches\.current\.settled\(activeId\)\)\.name : undefined/
    )
    expect(opening).toMatch(/const active = moved \?\? current\.tabs\.find\(\(tab\) => tab\.id === activeId\)\?\.database/)
  })
})

describe('closing a query window while its database switches are pending', () => {
  it('sends none of them that are still to be sent, and drops a run that waits for them', () => {
    const closing = part(/const closeTab = useCallback\([\s\S]*?\n {2}\)\n/)
    expect(closing).toMatch(
      /setWaitingRun\(tabId, null\)\s*switches\.current\.close\(tabId\)\s*engine\.send\(\{ type: 'closeTab', tabId \}\)/
    )
  })

  it('says nothing of a database file opened meanwhile but that it is open', async () => {
    vi.stubGlobal('window', {
      queryWorkshop: { platform: 'win32', onEngineExited: () => undefined },
      addEventListener: () => undefined
    })
    const { attachNotice } = await import('../src/renderer/src/App')
    const result: AttachResult = { name: 'sales', path: 'C:\\data\\sales.duckdb', readOnly: false, alreadyAttached: false }
    expect(attachNotice(result.path, result, { closed: true })).toEqual({ text: 'Opened "sales".', error: false })
    vi.unstubAllGlobals()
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

describe('a new query window made while a switch is pending', () => {
  it('starts in the database chosen for the window it came from', () => {
    expect(appSource).toMatch(/case 'newQuery':[\s\S]*?dispatch\(\{ type: 'newTab', id: crypto\.randomUUID\(\), database: switches\.current\.chosen\(tab\.id\) \}\)/)
  })
})
