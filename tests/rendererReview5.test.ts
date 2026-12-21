// What is said when a database file opens but the query window cannot be put in it, and where
// focus goes when a run takes away the grid that had it.
/// <reference path="../src/renderer/src/env.d.ts" />
// The page module brings in the editor, which loads its worker as Vite does.
/// <reference types="vite/client" />
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AttachResult } from '../src/shared/protocol'
import { ResultsPane, regainedFocus } from '../src/renderer/src/components/ResultsPane'
import { initialState } from '../src/renderer/src/state'
import type { Notice } from '../src/renderer/src/state'

// The editor needs Monaco, which needs a real page; what is tried here needs no editor.
vi.mock('../src/renderer/src/components/Editor', () => ({ Editor: () => null }))

type AttachNotice = (
  path: string,
  result: AttachResult,
  moved: { name: string } | { error: string } | null
) => Notice

describe('what is said when a database file is opened', () => {
  let attachNotice: AttachNotice
  beforeAll(async () => {
    // The page module looks at the platform, and the engine client listens for its port, as they load.
    vi.stubGlobal('window', {
      queryWorkshop: { platform: 'win32', onEngineExited: () => undefined },
      addEventListener: () => undefined
    })
    attachNotice = (await import('../src/renderer/src/App')).attachNotice
  })

  const path = 'C:\\data\\sales.duckdb'
  const result = (changes: Partial<AttachResult> = {}): AttachResult => ({
    name: 'sales',
    path,
    readOnly: false,
    alreadyAttached: false,
    ...changes
  })

  it('says it was opened when the query window went into it', () => {
    expect(attachNotice(path, result(), { name: 'sales' })).toEqual({ text: 'Opened "sales".', error: false })
    expect(attachNotice(path, result({ readOnly: true }), null)).toEqual({
      text: 'Opened "sales" read-only.',
      error: false
    })
    expect(attachNotice(path, result({ alreadyAttached: true, readOnly: true }), { name: 'sales' })).toEqual({
      text: '"sales" is already open (read-only).',
      error: false
    })
  })

  it('says the file is open, not that it could not be opened, when only the query window stayed where it was', () => {
    const error = 'TransactionContext Error: Current transaction is aborted (please ROLLBACK)\nmore detail'
    const notice = attachNotice(path, result(), { error })
    expect(notice.text).toBe(
      'Opened "sales", but this query window stays in its current database: ' +
        'TransactionContext Error: Current transaction is aborted (please ROLLBACK)'
    )
    expect(notice.text).not.toMatch(/Could not open/)
    expect(notice.detail).toBe(`${path}\n${error}`)
    expect(notice.error).toBe(true)
  })

  it('says the same of a file that was open already', () => {
    const notice = attachNotice(path, result({ alreadyAttached: true }), { error: 'No.' })
    expect(notice.text).toBe('"sales" is already open, but this query window stays in its current database: No.')
  })
})

describe('focus when a run takes the grid away', () => {
  it('puts focus back on the tab that is showing when the grid that had it went and none has come yet', () => {
    expect(regainedFocus(true, false, 'none', false)).toBe('tab')
  })

  it('puts it in the first grid once one is there', () => {
    // Straight away, when the new results are there by the time the pane is drawn again.
    expect(regainedFocus(true, false, 'none', true)).toBe('grid')
    // Or from the tab it was held on meanwhile.
    expect(regainedFocus(false, true, 'pane', true)).toBe('grid')
  })

  it('keeps holding focus on the tab while the run has brought no grid', () => {
    expect(regainedFocus(false, true, 'pane', false)).toBe(null)
  })

  it('never takes focus that is somewhere else, as in the editor', () => {
    expect(regainedFocus(false, false, 'elsewhere', true)).toBe(null)
    expect(regainedFocus(true, true, 'elsewhere', true)).toBe(null)
    // Nor focus the user has moved within the pane.
    expect(regainedFocus(false, false, 'pane', true)).toBe(null)
  })

  it('does not pull focus into the pane when it was not there to begin with', () => {
    expect(regainedFocus(false, false, 'none', true)).toBe(null)
  })

  it('still draws the pane where there is no page to ask about focus', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
    vi.stubGlobal('crypto', { randomUUID: () => 'first' })
    const tab = initialState().tabs[0]
    const markup = renderToStaticMarkup(
      createElement(ResultsPane, { tab, onPane: () => undefined, onSave: () => undefined })
    )
    expect(markup).toContain('Press F5 to execute the query.')
    vi.unstubAllGlobals()
  })
})
