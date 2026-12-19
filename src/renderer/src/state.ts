import type { CatalogDatabase, CellValue, ColumnInfo, EngineEvent } from '../../shared/protocol'

export interface ResultSet {
  /** Key of this result's rows in `rowStore`. */
  key: string
  resultId: number
  columns: ColumnInfo[]
  rowCount: number
  done: boolean
  truncated: boolean
}

export interface LogMessage {
  severity: 'info' | 'error'
  text: string
}

export type TabStatus = 'idle' | 'running' | 'ok' | 'error' | 'cancelled'

export interface QueryTab {
  id: string
  title: string
  runId: string | null
  status: TabStatus
  results: ResultSet[]
  messages: LogMessage[]
  startedAt: number | null
  elapsedMs: number | null
  pane: 'results' | 'messages'
}

export interface EngineInfo {
  state: 'connecting' | 'ready' | 'failed'
  version: string
  database: string
}

/** A one-off note in the status bar about something other than a query run. */
export interface Notice {
  text: string
  /** Shown as a tooltip, for text too long for the bar. */
  detail?: string
  error: boolean
}

export interface AppState {
  notice: Notice | null
  tabs: QueryTab[]
  activeId: string
  nextNumber: number
  resultsVisible: boolean
  engine: EngineInfo
  catalog: CatalogDatabase[]
}

export type Action =
  | { type: 'engine'; event: EngineEvent; now: number }
  | { type: 'newTab'; id: string }
  | { type: 'closeTab'; id: string; replacementId: string }
  | { type: 'activate'; id: string }
  | { type: 'runStarted'; tabId: string; runId: string; now: number }
  | { type: 'setPane'; tabId: string; pane: 'results' | 'messages' }
  | { type: 'toggleResults' }
  | { type: 'notice'; notice: Notice | null }

/**
 * Result rows live outside React state: they arrive in large chunks and are
 * appended in place, while the state only tracks how many there are.
 */
export const rowStore = new Map<string, CellValue[][]>()

export interface GridView {
  scrollTop: number
  scrollLeft: number
  /** Column widths the user set by dragging, by column index. */
  resized: Record<number, number>
}

/** Scroll position and column widths per result, so a grid comes back as it was left. */
export const gridViews = new Map<string, GridView>()

export function resultKey(runId: string, resultId: number): string {
  return `${runId}:${resultId}`
}

export function dropRows(tab: QueryTab): void {
  for (const result of tab.results) {
    rowStore.delete(result.key)
    gridViews.delete(result.key)
  }
}

// --- persistence: tab list in one key, each tab's SQL in its own key ---

const TABS_KEY = 'duckstudio.tabs'
const sqlKey = (tabId: string): string => `duckstudio.sql.${tabId}`

export function loadSql(tabId: string): string {
  return localStorage.getItem(sqlKey(tabId)) ?? ''
}

export function saveSql(tabId: string, sql: string): void {
  localStorage.setItem(sqlKey(tabId), sql)
}

export function forgetSql(tabId: string): void {
  localStorage.removeItem(sqlKey(tabId))
}

export function saveTabs(state: AppState): void {
  const saved = {
    tabs: state.tabs.map(({ id, title }) => ({ id, title })),
    activeId: state.activeId,
    nextNumber: state.nextNumber
  }
  localStorage.setItem(TABS_KEY, JSON.stringify(saved))
}

function blankTab(id: string, number: number): QueryTab {
  return {
    id,
    title: `SQLQuery${number}.sql`,
    runId: null,
    status: 'idle',
    results: [],
    messages: [],
    startedAt: null,
    elapsedMs: null,
    pane: 'results'
  }
}

export function initialState(): AppState {
  const base: Omit<AppState, 'tabs' | 'activeId' | 'nextNumber'> = {
    notice: null,
    resultsVisible: true,
    engine: { state: 'connecting', version: '', database: '' },
    catalog: []
  }
  try {
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null') as {
      tabs?: { id: string; title: string }[]
      activeId?: string
      nextNumber?: number
    } | null
    const tabs = (saved?.tabs ?? [])
      .filter((tab) => typeof tab?.id === 'string' && typeof tab?.title === 'string')
      .map((tab) => ({ ...blankTab(tab.id, 0), title: tab.title }))
    if (tabs.length > 0) {
      const activeId = tabs.some((tab) => tab.id === saved?.activeId) ? saved!.activeId! : tabs[0].id
      const nextNumber = Number.isInteger(saved?.nextNumber) ? saved!.nextNumber! : tabs.length + 1
      return { ...base, tabs, activeId, nextNumber }
    }
  } catch {
    // Unreadable saved state: start fresh.
  }
  const first = blankTab(crypto.randomUUID(), 1)
  return { ...base, tabs: [first], activeId: first.id, nextNumber: 2 }
}

function updateTab(state: AppState, tabId: string, update: (tab: QueryTab) => QueryTab): AppState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === tabId ? update(tab) : tab)) }
}

function applyEngineEvent(state: AppState, event: EngineEvent, now: number): AppState {
  switch (event.type) {
    case 'ready':
      return { ...state, engine: { state: 'ready', version: event.duckdbVersion, database: event.database } }
    case 'catalog':
      return { ...state, catalog: event.catalog }
    case 'formatted':
      // Answered through the engine client's promise, not through state.
      return state
    case 'fatal':
      return {
        ...state,
        engine: { ...state.engine, state: 'failed' },
        catalog: [],
        tabs: state.tabs.map((tab) => {
          const interrupted = tab.status === 'running'
          if (!interrupted && tab.id !== state.activeId) return tab
          return {
            ...tab,
            status: interrupted ? 'error' : tab.status,
            elapsedMs: interrupted && tab.startedAt !== null ? now - tab.startedAt : tab.elapsedMs,
            results: tab.results.map((result) => ({ ...result, done: true })),
            messages: [...tab.messages, { severity: 'error', text: event.text }],
            pane: 'messages'
          }
        })
      }
  }

  // Everything else belongs to one run; ignore events from a run the tab no longer shows.
  return updateTab(state, event.tabId, (tab) => {
    if (tab.runId !== event.runId || tab.status !== 'running') return tab
    switch (event.type) {
      case 'resultStart':
        return {
          ...tab,
          pane: 'results',
          results: [
            ...tab.results,
            {
              key: resultKey(event.runId, event.resultId),
              resultId: event.resultId,
              columns: event.columns,
              rowCount: 0,
              done: false,
              truncated: false
            }
          ]
        }
      case 'rows':
        return {
          ...tab,
          results: tab.results.map((result) =>
            result.resultId === event.resultId
              ? { ...result, rowCount: result.rowCount + event.rows.length }
              : result
          )
        }
      case 'resultEnd':
        return {
          ...tab,
          results: tab.results.map((result) =>
            result.resultId === event.resultId
              ? { ...result, rowCount: event.rowCount, truncated: event.truncated, done: true }
              : result
          )
        }
      case 'message':
        return { ...tab, messages: [...tab.messages, { severity: event.severity, text: event.text }] }
      case 'runEnd':
        return {
          ...tab,
          status: event.status,
          elapsedMs: event.elapsedMs,
          // Like SSMS: show Messages when something went wrong or there is no grid to show.
          pane: event.status === 'error' || tab.results.length === 0 ? 'messages' : tab.pane
        }
    }
  })
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'engine':
      return applyEngineEvent(state, action.event, action.now)
    case 'newTab': {
      const tab = blankTab(action.id, state.nextNumber)
      return { ...state, notice: null, tabs: [...state.tabs, tab], activeId: tab.id, nextNumber: state.nextNumber + 1 }
    }
    case 'closeTab': {
      const index = state.tabs.findIndex((tab) => tab.id === action.id)
      if (index === -1) return state
      const tabs = state.tabs.filter((tab) => tab.id !== action.id)
      if (tabs.length === 0) {
        // Never leave the window without a query tab.
        const tab = blankTab(action.replacementId, state.nextNumber)
        return { ...state, notice: null, tabs: [tab], activeId: tab.id, nextNumber: state.nextNumber + 1 }
      }
      const activeId =
        state.activeId === action.id ? tabs[Math.min(index, tabs.length - 1)].id : state.activeId
      return { ...state, notice: null, tabs, activeId }
    }
    case 'activate':
      return state.tabs.some((tab) => tab.id === action.id) ? { ...state, notice: null, activeId: action.id } : state
    case 'runStarted':
      return {
        ...updateTab(state, action.tabId, (tab) => ({
          ...tab,
          runId: action.runId,
          status: 'running',
          results: [],
          messages: [],
          startedAt: action.now,
          elapsedMs: null
        })),
        notice: null,
        resultsVisible: true
      }
    case 'setPane':
      return updateTab(state, action.tabId, (tab) => ({ ...tab, pane: action.pane }))
    case 'toggleResults':
      return { ...state, resultsVisible: !state.resultsVisible }
    case 'notice':
      return { ...state, notice: action.notice }
  }
}
