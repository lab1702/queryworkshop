// @vitest-environment happy-dom
// The title of the app's window: the query window in front, whether it has unsaved changes, and its database.
/// <reference path="../src/renderer/src/env.d.ts" />
import { afterEach, describe, expect, it } from 'vitest'
import { blankTab } from '../src/renderer/src/state/model'
import type { QueryTab } from '../src/renderer/src/state/model'
import { windowTitle } from '../src/renderer/src/windowTitle'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const tab = (changes: Partial<QueryTab> = {}): QueryTab => ({ ...blankTab('a', 1, 'mydb'), ...changes })
const on = (path: string): Partial<QueryTab> => ({ title: path.split('/').at(-1), file: { path, encoding: 'utf8' } })
const titleOf = (changes: Partial<QueryTab>): string => windowTitle([tab(changes)], tab(changes))

describe('windowTitle', () => {
  it('has the star the tab has', () => {
    expect(titleOf(on('/s/report.sql'))).toBe('report.sql - mydb - Query Workshop')
    expect(titleOf({ ...on('/s/report.sql'), dirty: true })).toBe('report.sql* - mydb - Query Workshop')
    // One that is on no file has none, on its tab as here.
    expect(titleOf({ dirty: true })).toBe('SQLQuery1.sql - mydb - Query Workshop')
  })

  it('has the folder of a script where another has its name, as the tab does', () => {
    const [north, south] = [tab({ ...on('/north/report.sql'), dirty: true }), tab({ ...on('/south/report.sql'), id: 'b' })]
    expect(windowTitle([north, south], north)).toBe('report.sql (north)* - mydb - Query Workshop')
  })

  it('is one line of a length to be read, whatever the names are', () => {
    expect(titleOf({ title: ' a\r\nb\u202egpj.sql\u0000\u2028 ', database: 'x\ty' })).toBe('a b gpj.sql - x y - Query Workshop')
    expect(titleOf({ title: '<b>&amp;"\'</b>' })).toBe('<b>&amp;"\'</b> - mydb - Query Workshop')
    const long = titleOf({ title: '\u{1f600}'.repeat(500) })
    expect(long).toBe(`${'\u{1f600}'.repeat(99)}… - mydb - Query Workshop`)
  })
})

describe('the title of the page', () => {
  it('follows the query window in front, its name, its changes and its database', async () => {
    const stored = {
      'queryworkshop.tabs': JSON.stringify({
        tabs: [
          { id: 'one', title: 'one.sql', database: 'memory', file: { path: 'C:\\s\\one.sql', encoding: 'utf8' } },
          { id: 'two', title: 'two.sql', database: 'memory' }
        ],
        activeId: 'one',
        nextNumber: 3
      }),
      'queryworkshop.sql.one': ''
    }
    const app = await startPage({ stored })
    await app.catalog('shop')
    expect(document.title).toBe('one.sql - memory - Query Workshop')

    // Told once however much is typed.
    const told: string[] = []
    const watch = new MutationObserver(() => told.push(document.title))
    watch.observe(document.head, { childList: true, subtree: true, characterData: true })
    for (const text of ['s', 'se', 'sel', 'select 1']) {
      app.editor.type('one', text)
      await settle()
    }
    watch.disconnect()
    expect(new Set(told)).toEqual(new Set(['one.sql* - memory - Query Workshop']))
    expect(document.title).toBe('one.sql* - memory - Query Workshop')

    await app.pick('shop')
    await app.answer('useDatabase', 'shop')
    expect(document.title).toBe('one.sql* - shop - Query Workshop')
    await app.goTo('two')
    expect(document.title).toBe('two.sql - memory - Query Workshop')
    await app.command('closeQuery')
    expect(document.title).toBe('one.sql* - shop - Query Workshop')
  })
})
