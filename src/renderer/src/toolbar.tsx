import { useEffect, useState } from 'react'
import type { Ref } from 'react'
import { sameName } from '../../shared/names'
import type { AppCommand, CatalogDatabase } from '../../shared/protocol'
import { keyHint } from './keys'
import { isMac } from './platform'
import { isBusy } from './state/model'
import type { AppState, QueryTab } from './state/model'
import { currentTheme, onThemeChange } from './theme'

/**
 * The databases the database box lists, and the one it shows. The query window's own database is
 * listed even if it is not attached (any more), so the box never lies. A name is matched as DuckDB
 * matches it, whatever its case, and shown as the catalog spells it, which is how the box lists it.
 */
export function databaseChoices(attached: string[], database: string): { names: string[]; value: string } {
  const listed = attached.find((name) => sameName(name, database))
  return listed === undefined ? { names: [database, ...attached], value: database } : { names: attached, value: listed }
}

/** What the database box shows of the database `value` beyond its name. */
export interface BoxDatabase {
  names: string[]
  value: string
  /** Set where it is known not to be attached, so that the window runs nothing. */
  missing?: boolean
  /** Its file, or null for one in memory; left out where that is not known. */
  path?: string | null
}

/** What the database box lists and shows for a query window in `database`. */
export function databaseBox(state: Pick<AppState, 'absent' | 'reopening' | 'engine'> & { catalog: CatalogDatabase[] }, database: string): BoxDatabase {
  const choices = databaseChoices(state.catalog.map(({ name }) => name), database)
  const entry = state.catalog.find(({ name }) => name === choices.value)
  if (entry) return { ...choices, path: entry.path }
  // Not while it may still come: as the app starts its files are opened one after the other.
  const missing = state.engine.state === 'ready' && !state.reopening && (state.absent ?? []).some((name) => sameName(name, database))
  return { ...choices, ...(missing ? { missing } : {}) }
}

/** The tooltip of the database box: the file too, by which shop and shop_2 are told apart. */
function boxTitle({ value, missing, path }: BoxDatabase): string {
  if (missing) return `"${value}" is not available. This query window runs nothing until you open it again or pick another database.`
  const where = path === undefined ? '' : `: ${path ?? `${value}, in memory`}`
  return `Current database of this query window${where}`
}

/**
 * Which of the toolbar's run buttons can be pressed for the active query window. `waiting` says a
 * run of it waits for its database switches to be over: Cancel calls that run off, as Alt+Break and
 * Query > Cancel do, and on a Mac the toolbar and the menu are the only ways to. Execute and
 * Estimated Plan would send nothing meanwhile, as one run at a time waits.
 */
export function runButtons(tab: QueryTab, waiting: boolean): { run: boolean; cancel: boolean } {
  // Also while a result is being saved as Parquet: the engine is running its query again.
  const busy = isBusy(tab) || waiting
  return { run: !busy, cancel: busy }
}

/**
 * The buttons above the query windows, and the box that says which database the active one is in. `ref` is for
 * the page to tell whether a control that has just been disabled had the keyboard. In a narrow window the buttons
 * are icons alone: the stylesheet hides their labels (`tool-label`), which name them all the same.
 */
export function Toolbar({ ref, database, running, buttons, actualPlan, onCommand, onDatabase }: {
  ref: Ref<HTMLDivElement>
  /** What the database box lists and shows: see `databaseBox`. */
  database: BoxDatabase
  /** Whether the active query window is busy. */
  running: boolean
  /** Which of the run buttons can be pressed: see `runButtons`. */
  buttons: { run: boolean; cancel: boolean }
  /** Whether executing also shows each query's plan. */
  actualPlan: boolean
  onCommand(command: AppCommand): void
  onDatabase(name: string): void
}) {
  // Set by the main process, from this button or View > Dark Mode; heard here as the window changes.
  const [theme, setTheme] = useState(currentTheme)
  useEffect(() => onThemeChange(setTheme), [])
  return (
    <div
      className="toolbar"
      role="toolbar"
      ref={ref}
      // A click on a button leaves the keyboard where it is, in the editor or the results, as F5
      // does. The dropdown takes it, as its list is gone through with the keys too.
      onMouseDown={(e) => {
        if (!(e.target as Element).closest('select')) e.preventDefault()
      }}
      // A disabled button, as the second click of a double click on Execute finds it, is told of no
      // mouse button, and the click takes the keyboard away all the same: it is given back.
      onPointerDown={(e) => {
        const held = document.activeElement
        if ((e.target as Element).closest('button:disabled') && held instanceof HTMLElement) setTimeout(() => held.focus())
      }}
    >
      <button
        className="tool-button"
        onClick={() => onCommand('newQuery')}
        title={`New Query (${keyHint('Mod+N')})`}
      >
        <span className="tool-glyph glyph-new" aria-hidden="true" />
        <span className="tool-label is-plain">New Query</span>
      </button>
      <span className="toolbar-separator" />
      <select
        className={'database-box' + (database.missing ? ' is-missing' : '')}
        title={`${boxTitle(database)}${isMac() ? '' : ' (Ctrl+U)'}`}
        aria-label="Current database"
        value={database.value}
        // Only while the window is busy, and not while a switch is pending: a box that is disabled
        // loses the keyboard, and the next arrow key would not choose the next database. The
        // switches are made in the order they were chosen. Nor while a run waits for them: it
        // waits for a database chosen meanwhile too, and runs there.
        disabled={running}
        onChange={(e) => onDatabase(e.target.value)}
      >
        {database.names.map((name) => (
          <option key={name} value={name}>
            {database.missing && name === database.value ? `${name} (not available)` : name}
          </option>
        ))}
      </select>
      <button
        className="tool-button"
        disabled={!buttons.run}
        onClick={() => onCommand('execute')}
        title="Execute (F5)"
      >
        <span className="tool-glyph glyph-run" aria-hidden="true" />
        <span className="tool-label is-execute">Execute</span>
      </button>
      <button
        className="tool-button"
        disabled={!buttons.cancel}
        onClick={() => onCommand('cancel')}
        title={isMac() ? 'Cancel Executing Query' : 'Cancel Executing Query (Alt+Break)'}
        aria-label="Cancel Executing Query"
      >
        <span className="tool-glyph glyph-stop" aria-hidden="true" />
      </button>
      <span className="toolbar-separator" />
      <button
        className="tool-button"
        disabled={!buttons.run}
        onClick={() => onCommand('estimatedPlan')}
        title={`Display Estimated Execution Plan (${keyHint('Mod+L')}). The statements are not executed.`}
      >
        <span className="tool-glyph glyph-plan" aria-hidden="true" />
        <span className="tool-label is-plan">Estimated Plan</span>
      </button>
      <button
        className={'tool-button' + (actualPlan ? ' is-on' : '')}
        aria-pressed={actualPlan}
        onClick={() => onCommand('toggleActualPlan')}
        title={`Include Actual Execution Plan (${keyHint(isMac() ? 'Mod+Shift+M' : 'Mod+M')}). Each query you execute also shows its plan, if DuckDB makes one.`}
      >
        <span className="tool-glyph glyph-plan is-actual" aria-hidden="true" />
        <span className="tool-label is-plan">Actual Plan</span>
      </button>
      <span className="toolbar-separator" />
      <button
        className="tool-button"
        onClick={() => onCommand('format')}
        title={`Format SQL (${keyHint('Shift+Alt+F')}), using DuckDB's own formatter`}
      >
        <span className="tool-glyph glyph-format" aria-hidden="true" />
        <span className="tool-label is-plain">Format</span>
      </button>
      <span className="toolbar-spacer" />
      <button
        className={'tool-button' + (theme === 'dark' ? ' is-on' : '')}
        aria-pressed={theme === 'dark'}
        aria-label="Dark Mode"
        onClick={() => window.queryWorkshop.setTheme(theme === 'dark' ? 'light' : 'dark')}
        title={theme === 'dark' ? 'Dark Mode is on. Switch to the light theme.' : 'Dark Mode. Switch to the dark theme.'}
      >
        <span className="tool-glyph glyph-theme" aria-hidden="true" />
      </button>
    </div>
  )
}
