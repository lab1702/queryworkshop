# DuckStudio

A DuckDB IDE for people who are used to SQL Server Management Studio: Object
Explorer on the left, tabbed query windows, F5 to execute, Results and Messages
underneath, and a status bar that tells you what happened.

Status: early. The first milestone works — open the app, type a query, press
F5, read the grid — against an in-memory database.

## What works today

- In-memory DuckDB session on launch, no connect dialog
- Query tabs, each with its own connection (temporary tables stay per tab)
- F5 or Ctrl+E runs the selection, or the whole script when nothing is selected
- Multi-statement scripts with one grid per result set; `GO` is accepted as a batch separator
- Cancel a running query (toolbar, Query menu, or Alt+Break)
- Results grid that only renders the rows in view; nested values shown as JSON
- Messages tab with row counts and DuckDB's error text
- Object Explorer listing databases, tables, views and columns, refreshed after each run
- Format SQL (Shift+Alt+F, or Ctrl+K Ctrl+D) with DuckDB's own formatter, the one the DuckDB CLI ships
  with; formats the selection if there is one, keeps `GO` lines, and leaves SQL that does not parse alone
- Ctrl+R toggles the results pane; Ctrl+N opens a new query; Ctrl+F4 closes it
- Query text is saved as you type and restored on the next launch

Results are capped at 200,000 rows per result set for now; the Messages tab
says so when a result is cut off. Temporary tables and views work, but Object
Explorer does not list them yet: they are private to the tab that made them.

Ctrl+Tab and Ctrl+Shift+Tab move between query tabs.

Format SQL gives exactly what DuckDB's formatter gives, including one thing
worth knowing: an unquoted name that is also a keyword (`first`, `key`,
`index`, ...) is upper-cased along with the keywords, so `select a as first`
becomes `SELECT a AS FIRST` and the column is then called `FIRST`. Quote the
name to keep its spelling.

## Not yet

Opening and attaching database files, drag-and-drop of CSV/Parquet files,
catalog-aware completion, copy with headers and export, right-click scripting
(Select Top 1000, Script as CREATE), graphical query plans, installers.

## Development

Requires Node.js 22 or later.

```sh
npm install
npm run dev        # run the app with hot reload
npm test           # unit tests (statement batching, engine)
npm run test:e2e   # builds, launches the app, and drives it
npm run typecheck
```

## How it is put together

| Folder | Runs in | Does |
|---|---|---|
| `src/main` | Electron main process | Window, menu, starts the engine process |
| `src/engine` | Electron utility process | Owns the DuckDB instance, runs scripts, reads the catalog |
| `src/preload` | Preload script | Hands the renderer a message port to the engine |
| `src/renderer` | Browser window | React shell, Monaco editor, grid |
| `src/shared` | All of them | Message types and the `GO` batch splitter |

The renderer talks to the engine directly over a message port, so result rows
do not pass through the main process, and a long query never blocks the window.

## License

MIT
