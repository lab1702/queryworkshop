# Querywright

A SQL IDE for DuckDB, for people who are used to SQL Server Management Studio: Object
Explorer on the left, tabbed query windows, F5 to execute, Results and Messages
underneath, and a status bar that tells you what happened.

Status: early. You can open the app, open or create database files, type a
query, press F5 and read the grid.

## What works today

- In-memory DuckDB session on launch, no connect dialog
- Open (Ctrl+O) takes `.sql` files, data files and database files; Save (Ctrl+S) and Save As
  (Ctrl+Shift+S) write the query window to a `.sql` file. A window on a file is named after it,
  shows `*` while it has unsaved changes, and asks before it closes with them. A file keeps the
  encoding (UTF-8, with or without a mark, or UTF-16) and the line endings it came in
- A file that another program changed is not saved over without asking. On the next launch a
  window with no changes of its own shows the file as it is now; one with unsaved changes keeps them
- File > Open Recent lists the last ten scripts and database files you opened or saved
- Graphical query plans, as in SSMS: Ctrl+L draws the estimated plan without running anything; with Include Actual Execution Plan on (Ctrl+M), each query you execute also shows its plan with the rows and time of every operator
- Open Database, Open Database Read-Only and New Database, from the File menu or by
  right-clicking in Object Explorer; several files can be open side by side
- A database dropdown per query window, as in SSMS; `USE` in a script moves it too
- Right-click a database to reopen it read-only or read-write, or to detach it, which releases
  the file so other programs can open it
- Completion that knows your databases: tables and views after `FROM`, columns of the tables in
  the query (and after `alias.`), schemas and databases after a dot, DuckDB's functions and
  keywords. Tab takes a suggestion; Enter always starts a new line
- Right-click a table or view in Object Explorer: Select Top 1000 Rows and Summarize run in a
  new query window; Script as CREATE, SELECT, INSERT or DROP writes the statement there for you
  to read first
- Drag `.sql` files onto the window to open them; drag CSV, TSV, JSON or Parquet files onto the window to get a new query window with a
  `SELECT * FROM read_csv('...') LIMIT 1000` query for each, already run; drop a DuckDB database
  file to open it
- The databases you had open are opened again, in the same mode, on the next launch; one whose
  file cannot be opened stays listed as "not available" until you try again, open its file
  again or forget it
- A query never runs in a different database from the one its window shows: if that database
  is gone, nothing runs and the message says so
- A file cannot be detached or reopened while a query is running or a query window has an open
  transaction, because DuckDB would keep the file locked
- Query tabs, each with its own connection (temporary tables stay per tab)
- F5 or Ctrl+E runs the selection, or the whole script when nothing is selected
- Multi-statement scripts with one grid per result set; `GO` is accepted as a batch separator
- Cancel a running query (toolbar, Query menu, or Alt+Break)
- Results grid that only renders the rows in view; nested values shown as JSON
- Select cells as in a spreadsheet: click, drag, Shift+click, the arrow keys, a column header, a
  row number, or the corner for everything. Ctrl+C copies, Ctrl+Shift+C copies with the column
  names; both are on the right-click menu too
- Double-click a cell (or press Enter) to see its whole value: lists, structs, maps and JSON as a
  tree you can open and close, long text in full
- Save Results As (right-click a grid, or the File menu) writes the grid to CSV, tab-separated
  text or JSON, going by the file name you give; name it `.parquet` and DuckDB runs the query
  again and writes all of its result as Parquet, with every type kept
- Messages tab with row counts and DuckDB's error text
- Object Explorer listing databases, tables, views and columns, refreshed after each run
- Format SQL (Shift+Alt+F, or Ctrl+K Ctrl+D) with DuckDB's own formatter, the one the DuckDB CLI ships
  with; formats the selection if there is one, keeps `GO` lines, and leaves SQL that does not parse alone
- Ctrl+R toggles the results pane; Ctrl+N opens a new query; Ctrl+F4 closes it
- Query text is saved as you type and restored on the next launch, whether or not it is in a
  file; a query that was never saved to a file closes without asking
- Closing Querywright asks first if a query is running, results are being saved, a query window
  has an open transaction, or there are changes too large to keep for the next launch; otherwise
  it closes without a word
- On the way out every database is closed properly, so what you committed is in the database
  file itself and not left in a `.wal` file beside it

Results are capped at 200,000 rows per result set for now; the Messages tab
says so when a result is cut off. Save Results As to CSV, tab-separated text or
JSON saves what the grid holds, so a result that was cut off is saved cut off,
and the status bar says so. Saving as Parquet runs the query again and saves
all of it. Temporary tables and views work, but Object
Explorer does not list them yet: they are private to the tab that made them.

Ctrl+Tab and Ctrl+Shift+Tab move between query tabs.

Format SQL gives exactly what DuckDB's formatter gives, including one thing
worth knowing: an unquoted name that is also a keyword (`first`, `key`,
`index`, ...) is upper-cased along with the keywords, so `select a as first`
becomes `SELECT a AS FIRST` and the column is then called `FIRST`. Quote the
name to keep its spelling.

## Development

Requires Node.js 22.12 or later (22, 24, or 26 and up; the odd-numbered 23 and
25 are not supported by the test runner).

Every push to main and every pull request runs the type check and unit tests
on Windows, macOS and Linux, and the end-to-end suite on Windows and Linux.

```sh
npm install
npm run dev        # run the app with hot reload
npm test           # unit tests (statement batching, engine)
npm run test:e2e   # builds, launches the app, and drives it
npm run typecheck
```

## Installers

`npm run dist` builds the installer for the platform it runs on, into `dist/`:

| Platform | File | Notes |
|---|---|---|
| Windows (x64) | `Querywright-<version>-win-x64.exe` | Installs for the current user by default, without administrator rights; it also offers an all-users install, which asks for them |
| macOS (Apple Silicon) | `Querywright-<version>-mac-arm64.dmg` | |
| Linux (x64) | `Querywright-<version>-linux-x86_64.AppImage` | Make it executable and run it; needs FUSE 2 (`libfuse2`; on Ubuntu 24.04 and later `sudo apt install libfuse2t64`) |

The installers are not signed with a certificate, so the operating system asks
before running them. On Windows, SmartScreen shows "Windows protected your PC":
choose More info, then Run anyway. On macOS, try to open the app once (it is
blocked), then choose Open Anyway under System Settings > Privacy & Security.

In the installed app, a relative path in SQL, as in `COPY t TO 'out.csv'`, is
relative to your home folder. Starting the app a second time brings the window
that is already open to the front.

`npm run test:dist` builds the app as an installer would lay it out and checks
that it starts and runs a query. `npm run icon` redraws `build/icon.png` from
`build/icon.svg`.

Pushing a tag such as `v0.1.0` has GitHub Actions build all three and attach
them to a draft release (`.github/workflows/release.yml`).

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

## Names

Querywright is an independent project. It is not affiliated with or endorsed by
the DuckDB Foundation or by Microsoft. DuckDB is a trademark of the DuckDB
Foundation; SQL Server is a trademark of Microsoft.

## License

MIT
