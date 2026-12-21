# Query Workshop

![Query Workshop with a query in the editor and its estimated plan underneath](docs/screenshot.png)

A SQL IDE for DuckDB, for people who are used to SQL Server Management Studio: Object
Explorer on the left, tabbed query windows, F5 to execute, Results and Messages
underneath, and a status bar that tells you what happened.

Status: beta. It is ready to be tried on real work, but keep a copy of any database
or script you cannot afford to lose.

## Download

The installers are on the [Releases page](https://github.com/lab1702/queryworkshop/releases):

| Platform | File | Notes |
|---|---|---|
| Windows (x64) | `QueryWorkshop-<version>-win-x64.exe` | Installs for the current user by default, without administrator rights; it also offers an all-users install, which asks for them |
| macOS (Apple Silicon) | `QueryWorkshop-<version>-mac-arm64.dmg` | |
| Linux (x64) | `QueryWorkshop-<version>-linux-x86_64.AppImage` | Make it executable and run it; needs FUSE 2 (`libfuse2`; on Ubuntu 24.04 and later `sudo apt install libfuse2t64`) |

The installers are not signed with a certificate, so the operating system asks
before running them. On Windows, SmartScreen shows "Windows protected your PC":
choose More info, then Run anyway. On macOS, try to open the app once (it is
blocked), then choose Open Anyway under System Settings > Privacy & Security.

## Reporting problems

Please report anything that goes wrong, or that is not what you expected, under
[Issues](https://github.com/lab1702/queryworkshop/issues); Help > Report a Problem in the app
goes there too. Say which version you have (it is at the bottom of the Help menu), which
operating system, and what you did, with the SQL if you can share it. Issues are public, so
leave out anything private, such as passwords or real data.

## Known limits

- Query Workshop does not update itself or say when there is a new version. Help > Downloads and
  Release Notes opens the page to look on
- There are no installers for Intel Macs, or for Windows and Linux on ARM
- The grid holds at most 200,000 rows of a result; Save Results As Parquet saves all of them
- Object Explorer does not list temporary tables, views and macros
- Format SQL upper-cases unquoted names that are also keywords, such as `first` or `key`

## What works today

- In-memory DuckDB session on launch, no connect dialog. What you make in the `memory` database is
  gone when Query Workshop closes, without a question, and Object Explorer says "not saved" beside it. To keep
  it, right-click `memory` and choose Save to Database File, which copies it to a new database file. What an
  open transaction has not committed is not copied. DuckDB cannot copy some databases, such as one with a
  table whose rows refer to others of the same table: then nothing is saved, and Query Workshop says so
- Open (Ctrl+O) takes `.sql` files, data files and database files; Save (Ctrl+S) and Save As
  (Ctrl+Shift+S) write the query window to a `.sql` file. A window on a file is named after it,
  shows `*` while it has unsaved changes, and asks before it closes with them. A file keeps the
  encoding (UTF-8, with or without a mark, or UTF-16) and the line endings it came in; one that
  mixes line endings is saved with the kind most of its lines have. Only a plain file is opened
  as a script: a device, a pipe or a folder, or a link to one, is refused, and so is a file larger
  than 64 MiB, even one that grows past that while it is being read
- A file that another program changed is not saved over without asking. On the next launch a
  window with no changes of its own shows the file as it is now; one with unsaved changes keeps them
- A save that fails part-way, as on a full disk or a network drive that drops, puts back what the
  file held, and removes a file the save was making anew (one that had been deleted, or a new name
  given to Save As). If even that fails, the status bar says the file may now be incomplete, and the query
  window keeps its text as unsaved changes, also if you undo them, until a save succeeds. If
  Query Workshop is stopped while it saves, the query window comes back at the next launch with its
  text as unsaved changes, rather than showing the file, and the next save asks before it writes
  over the file, saying that the save that was stopped may be what changed it. Only a save
  stopped at the very moment it begins may go unnoticed, before the note that it is under way has
  reached the disk. A file over 64 MiB, which only Save As can write over, is not kept while it is
  written, so a failed save over one leaves it incomplete, and the status bar says so
- Saving to a name that is a link to a file that is gone makes the file the link leads to. A file that
  another query window is on, or is still being saved to, cannot be saved to with Save As; opening it
  goes to that window
- File > Open Recent lists the last ten scripts and database files you opened or saved; a
  database that was open read-only is opened read-only again from there
- `.sql` and database files given on the command line, or through "Open with", are opened, also
  when Query Workshop is already running. A database opened this way, or with a double-click, is
  opened read-write, even if it was open read-only last time. If it is open read-only already, as
  it is when it was still open read-only when Query Workshop last closed, it is reopened read-write,
  and the status bar says so. This does not happen if you opened it read-only, or made it so,
  since Query Workshop started, other than with an ATTACH in a script. The installers register
  Query Workshop for `.duckdb` and `.ddb` databases: on Windows the installer makes it the default
  app for them, and on macOS and Linux it is offered under "Open with" for them and for `.sql`
  scripts too. On Windows it is not registered for `.sql`, so that it does not take over the app
  those scripts open in. It is not registered for `.db`, which many other programs use. On
  Linux, `.duckdb` files are offered to it only where the tool that integrates the AppImage
  installs the file type it carries
- Graphical query plans, as in SSMS: Ctrl+L draws the estimated plan without executing the
  statements. It plans nothing while the query window has a transaction open, because a
  statement that cannot be planned would make DuckDB abort the transaction and lose its changes;
  commit it or roll it back first. With Include Actual Execution Plan on (Ctrl+M), each query you
  execute also shows its plan with the rows and time of every operator. Your own DuckDB profiling
  settings, `profiling_coverage` included, are put back when the run ends, and Query Workshop's own
  queries do not take the place of your last query's profile in your profile file. The one
  exception is a statement that changes the profiling settings themselves: under
  `profiling_coverage = 'all'` the file then holds Query Workshop's look at the new settings in place
  of that statement's profile, until your next query. If DuckDB cannot write the plan of a statement, as
  when something cleans the temporary folder during the run, the statement is still reported as
  run, with what it changed kept, and the rest of the script runs without plans. To plan a
  script, DuckDB still opens the files and contacts the addresses the script names, so an
  estimated plan is not a safe way to look at a script from someone else. A statement with a `PIVOT`
  that does not list its values with `IN` gets no estimated plan, because DuckDB has to run a query
  for those values before it can plan it: Messages says so, and the rest of the script is planned
- Open Database, Open Database Read-Only and New Database, from the File menu or by
  right-clicking in Object Explorer; several files can be open side by side. New Database
  does not take the name of a file that is already there. A database you open puts the query
  window you opened it from in it, also when you have gone to another window while the file was
  opening, unless you chose another database for that window meanwhile, in its dropdown or with a
  USE, or it is running a query when the file is open. Of several files opened together, the window
  ends in the last one that opens
- A database dropdown per query window, as in SSMS; `USE` in a script moves it too. A new query
  window, and one for a script you open, starts in the database of the window you were in
- Right-click a database to reopen it read-only or read-write, or to detach it, which releases
  the file so other programs can open it. A database that a script attached with an encryption
  key or other `ATTACH` options is not reopened this way, since the app cannot repeat them: it
  is left as it is, and you are told to `DETACH` and `ATTACH` it again in a query window. If
  the file cannot be opened again either way, as when a network drive has dropped, the database
  stays listed as "not available" so you can try again
- Completion that knows your databases: tables and views after `FROM`, columns of the tables in
  the query (and after `alias.`), of the table that `ALTER TABLE`, `CREATE INDEX` or `COPY` names,
  and after `excluded.` in `ON CONFLICT DO UPDATE`, schemas and databases after a dot, DuckDB's functions and
  keywords, and your own macros, written with their schema when they are not in the main schema
  of the window's database, and with their database too when they are in another database. It also
  knows the columns of a query in `WITH` or in a subquery, from its select list. What fits where the
  cursor is comes first: `fr` and Tab after `SELECT *` gives `FROM`. Tab takes a suggestion; Enter
  always starts a new line
- Right-click a table or view in Object Explorer: Select Top 1000 Rows and Summarize run in a
  new query window; Script as CREATE, SELECT or DROP, and for a table Script as INSERT, writes
  the statement there for you to read first. Summarize is written out as the query DuckDB's
  SUMMARIZE runs, with DuckDB's own functions named in full, so a macro named min, avg or the
  like cannot answer in their place
- Macros made with `CREATE MACRO` are listed under each database's Macros folder, table macros
  marked as such; open one to see how it is called. Right-click it for Script as CREATE, SELECT
  or DROP. DuckDB's catalog does not keep a parameter's default, so Script as CREATE and SELECT ask DuckDB
  for it with a call no overload can take, which it turns down before it looks at the macro's
  body: nothing the macro reads is opened. When DuckDB will not say, the script says so at the top
- Drag `.sql` files onto the window to open them; drag CSV, TSV, JSON or Parquet files onto the window to get a new query window with a
  `SELECT * FROM system.main.read_csv('...') LIMIT 1000` query for each, already run (the full
  name means a database you have open cannot put a `read_csv` of its own in place of DuckDB's); drop a DuckDB database
  file to open it. Line-delimited JSON (`.jsonl`, `.ndjson`) and `.parq` count too, and so do CSV, TSV
  and JSON files compressed with gzip or zstd (`.csv.gz`, `.json.zst`)
- The databases you had open are opened again, in the same mode, on the next launch; one whose
  file cannot be opened stays listed as "not available" until you try again, open its file
  again or forget it. This is for database files on this computer: one a script attached by
  address (`https://`, `s3://`, `md:`) is not opened again, and neither is one it attached with
  an encryption key or other `ATTACH` options, which the app cannot repeat
- A query never runs in a different database from the one its window shows: if that database
  is gone, or another file has been attached under its name since, nothing runs (or is saved)
  and the message says so, also in a window that has not run anything yet and in one that came back
  at launch, which remembers the file of its database. A database reopened read-only or read-write, or the same file opened
  again, is still the window's own; to run in another file attached under the name, pick another
  database in the window's dropdown and then that one again
- A file cannot be detached or reopened while a query is running or a query window has an open
  transaction, because DuckDB would keep the file locked
- Query tabs, each with its own connection (temporary tables stay per tab). Long queries in several
  windows do not keep another window, or Object Explorer, waiting to begin. A `*` after a tab's name
  marks changes that are not saved in its file, and a green triangle before it a query that is running.
  When there are more tabs than fit, the row scrolls, and the arrow at its end lists all of them
- If the database engine stops, the query window you are in, those that were running and those that had
  a transaction open say so in Messages, and that the open transaction was rolled back, or, in one that
  was running, that it was unless the run had committed it already
- F5 or Ctrl+E runs the selection, or the whole script when nothing is selected. Running or cancelling
  from the toolbar leaves the keyboard in the editor
- Multi-statement scripts with one grid per result set, which share the height of the pane; `GO` is
  accepted as a batch separator. The `LINE` of an error is the line of the script, whichever batch or
  statement it is in and also when only a selection is run. Click it, or double-click the error, to put
  the cursor at the place, which is still found when you have edited lines above it. An error DuckDB
  gives no line for names the line its batch starts at, in a script of several batches.
  A query that also changes data, in its `WITH`, shows its rows as any other does.
  A `COMMIT` of a transaction that has failed is reported as the rollback DuckDB makes of it, and
  the script stops there. The results, the messages and the plans come back scrolled as they were left
  when you have looked at another tab of the pane or at another query window
- Cancel a running query (toolbar, Query menu, or Alt+Break)
- Results grid that only renders the rows in view, and of a very wide result only the columns
  near it; nested values shown as JSON, with the numbers in them as numbers
- Select cells as in a spreadsheet: click, drag, Shift+click, the arrow keys, a column header, a
  row number, or the corner for everything. Ctrl+C copies, Ctrl+Shift+C copies with the column
  names; both are on the right-click menu too. Right-clicking a column header selects that column,
  unless it is in the selection already. With nothing selected nothing is copied, and the status bar
  says so. A NUL character is copied as `␀`, since on Windows a paste would stop at it. Edit > Select
  All selects all of what has the keyboard: the cells of a grid, the script in the editor, the messages
- Double-click a cell (or press Enter) to see its whole value: lists, structs, maps and JSON as a
  tree you can open and close, with the text in them in quotes, long text in full
- Save Results As (right-click a grid, or the File menu) writes the grid to CSV, tab-separated
  text or JSON, going by the file name you give: `.json` is one array of objects, `.jsonl` or
  `.ndjson` one object per line, `.tsv`, `.tab` or `.txt` tab-separated, and any other name
  CSV. A CSV file starts with the mark that tells Excel it is UTF-8, except where the name of its first
  column has to be in quotes, as `round(x, 2)` has, since DuckDB would then read the columns wrong. A
  name or value with a `#` in it is put in quotes, as DuckDB does, so that it is not read as a comment. In JSON, a FLOAT or DOUBLE that is infinite or not a number is written as `Infinity`,
  `-Infinity` or `NaN` without quotes, as DuckDB writes it, so DuckDB reads the column back as
  numbers; so is one inside a JSON value, however DuckDB had it spelled (`nan`, `inf`, `-NaN`
  and the like). Strict JSON has no way to write these, so some other programs refuse such a file
  (the grid and Copy keep them in quotes). A name ending in `.gz` or `.zst` is refused, since what is written is not compressed and
  could not be read back under that name. Name it `.parquet` or `.parq` and DuckDB runs the query again and writes all of its result as
  Parquet, each column with the type it has where Parquet has that type. Where it has not, the
  column is written as the nearest type it has: a HUGEINT or UHUGEINT (which is what the sum of
  a BIGINT column is) as DECIMAL(38,0), with every digit kept, and a number of more than 38
  digits is not saved at all rather than saved wrong; an INTERVAL as VARCHAR, since Parquet's own keeps
  whole milliseconds only and no negative ones; an ENUM, BIT or BIGNUM as VARCHAR; a UNION
  as a STRUCT; a TIMESTAMP_S or TIMESTAMP_MS as TIMESTAMP; an array of fixed length as a list;
  and a TIME WITH TIME ZONE as the same time in UTC. Saving over a file that is there keeps who may read
  and change it, and where the name is a link, the file it leads to is written. A file that is read-only,
  or that another program has open and does not share, as Excel does, is refused before any work is done
- Messages tab with row counts and DuckDB's error text. It follows a running script, and shows the first
  error when it fails, unless you have scrolled it yourself
- Object Explorer listing databases, tables, views, columns and macros, refreshed after each run
- Format SQL (Shift+Alt+F, or Ctrl+K Ctrl+D) with DuckDB's own formatter, the one the DuckDB CLI ships
  with; formats the whole lines the selection is on if there is one, keeps `GO` lines, and leaves SQL
  that does not parse alone. A column block, or selections on lines next to each other, is formatted
  as one piece, and selections apart from each other each on their own; the status bar says how all
  of them went. A blank line in a block that starts at the left edge keeps it one piece, but a line
  too short to reach the block's left edge is left out of the block, which splits it there
- Ctrl+R toggles the results pane; Ctrl+N opens a new query; Ctrl+F4 closes it; Ctrl+Shift+T brings it back
- Dark mode: the button at the right-hand end of the toolbar, or View > Dark Mode, switches the
  whole window to dark and back: the editor, grids, plans, the right-click menus and the value
  viewer. Open, Save and the other dialogs the system draws go with it on macOS; on Windows and
  Linux they keep the system's own colours. It starts light, whatever the system uses, and keeps
  your choice for the next launch
- Query text is saved as you type and restored on the next launch, whether or not it is in a
  file; a query that was never saved to a file closes without asking about its text. File > Reopen
  Closed Query (Ctrl+Shift+T) brings back the one closed last, and then those before it, up to 20 of them,
  until Query Workshop closes: one that was never saved with the text it had, and a script from its file,
  or with the text it had if the file is gone, each in the database it was in. Closing a
  query window that is running a query or saving results, or that has an open transaction, asks
  first, since the query would be cancelled and the transaction rolled back
- Closing Query Workshop asks first if a query is running, results are being saved, a database file
  is being opened or closed, a query window has an open transaction, or there are changes too
  large to keep for the next launch, and also when the window is too busy to say; otherwise it
  closes without a word
- On the way out every database is closed properly, so what you committed is in the database
  file itself and not left in a `.wal` file beside it. Writing a large database out of its `.wal`
  file can take a while; the window is hidden meanwhile, and Query Workshop waits for as long as the
  work goes on, up to ten minutes. A query that does not stop when it is cancelled is waited for a
  few seconds only. A script that is still being saved is finished first, for up to half a minute,
  and no other save is started once you have chosen to quit, so the file is not left with only
  part of its new text. A database that is still being opened when you quit is
  finished first, and the databases that were already open are written out before that. When
  Windows shuts down or signs you out,
  Query Workshop holds it back while it does this; if Windows ends it anyway, a `.wal` file can be
  left, and DuckDB takes it in the next time the database is opened. A results file that was
  still being saved is thrown away; on a drive that has stopped answering that is waited for half a
  minute at most. What could not be removed, or was left when the app was ended, is removed the next
  time Query Workshop starts or, if its drive is away then, at a later start within 90 days. On Windows,
  complete results that were just being copied over an existing file are kept: that file may have only
  part of them, and all of them are next to it, as `sales (complete).csv`

Results are capped at 200,000 rows per result set for now; a line under the grid,
the row count in the status bar and the Messages tab say so when a result is cut off. The rest of a query is then stopped; a statement
that changes data is run to its end, so that its change is made in full. Save Results As to CSV, tab-separated text or
JSON saves what the grid holds, so a result that was cut off is saved cut off,
and the status bar says so until your next action (its tooltip has the whole text
where the bar has no room for it); the same goes for the rows of a query that was
cancelled while they were arriving. Saving as Parquet runs the query again and
saves all of it. That is refused once the query window is in another time zone
than when the query ran, which could change the instants, dates and hours. It
is also refused once temporary tables, views or macros have been made, replaced
or dropped in the window since the query ran, because DuckDB looks in those
first; once a variable has been set or reset with `SET VARIABLE` in the window,
which `getvariable()` would read; once a setting that changes what a query
gives has another value, such as `default_order`, `default_null_order`,
`default_collation` or `integer_division`, some of which hold for every query
window; and once a database the query could read has been detached and another
attached under its name. The message names a changed setting and says how to
set it back. A database file reopened read-only or read-write is still the same
database. A
query that takes numbers from a temporary sequence cannot be saved as Parquet,
which is only found out by running it: the sequence has moved on by then.
Temporary tables, views and macros work, but Object Explorer does not list them yet:
they are private to the tab that made them.

Ctrl+Tab and Ctrl+Shift+Tab move between query tabs. In the editor Tab indents,
so to leave the editor with the keyboard press Ctrl+Shift+M: Tab and Shift+Tab
then move to the rest of the window, and the status bar says so, until
Ctrl+Shift+M is pressed again. On the query tabs themselves the arrow keys, Home
and End move to another tab, and Delete closes the one that has the keyboard. The
splitters beside Object Explorer and above the results take the keyboard too: the
arrow keys move them, and Home and End make the pane as small or as large as it
goes. In a grid, Alt+Right and Alt+Left widen and narrow the column of the active
cell. Shift+F10 or the Menu key opens the right-click menu of the row the keyboard
is on in Object Explorer, or of the active cell in a grid, on macOS too. When that row
goes, as after Detach, the keyboard moves to the row next to it, or the one it was under.

On macOS the shortcuts above are pressed with Cmd where they say Ctrl (Cmd+O,
Cmd+L, Cmd+K Cmd+D and so on), with these exceptions: Ctrl+Tab and
Ctrl+Shift+Tab stay as they are, and so does Ctrl+Shift+M; Include Actual
Execution Plan is Cmd+Shift+M, because Cmd+M minimizes the window; Close Query
is Cmd+W; on the query tabs the key labelled delete closes the one that has the
keyboard, as Delete does; and since a Mac
keyboard has no Break key, a query is cancelled from the toolbar or the Query
menu.

Format SQL gives exactly what DuckDB's formatter gives, including one thing
worth knowing: an unquoted name that is also a keyword (`first`, `key`,
`index`, ...) is upper-cased along with the keywords, so `select a as first`
becomes `SELECT a AS FIRST` and the column is then called `FIRST`. Quote the
name to keep its spelling.

## Development

Requires Node.js 22.12 or later (22, 24, or 26 and up; the odd-numbered 23 and
25 are not supported by the test runner).

Every push to main and every pull request runs the type check and unit tests
and the end-to-end suite on Windows, macOS and Linux.

```sh
npm install
npm run dev        # run the app with hot reload
npm test           # unit tests: the engine and everything else that runs without a window
npm run test:e2e   # builds, launches the app, and drives it
npm run typecheck
npm run screenshot # builds, and takes docs/screenshot.png again
```

The screenshot at the top of this file is taken again on Windows after every
push to main that changes `src/`, and committed when it came out different.

## Installers

`npm run dist` builds the installer for the platform it runs on, into `dist/`.
DuckDB's library is the one `npm install` fetched for the machine, so each
installer is built on the kind of machine it is for, as listed under
[Download](#download); the build stops if the library for that platform and
processor is not in the app.

In the installed app, a relative path in SQL, as in `COPY t TO 'out.csv'`, is
relative to your home folder. Starting the app a second time brings the window
that is already open to the front, and opens there the files it was started with. Started while Query Workshop is
closing, it opens again with those files once it has closed.

`npm run test:dist` builds the app as an installer would lay it out and checks
that it starts and runs a query; unlike the installers, that build lets the test
drive it through the Node.js inspector (`--inspect`). `npm run icon` redraws
`build/icon.png` from `build/icon.svg`.

Pushing a tag such as `v0.1.0-beta.1` has GitHub Actions build all three and attach
them to a draft release (`.github/workflows/release.yml`), together with
`SHA256SUMS.txt`, which holds the SHA-256 checksum of each. The tag must be the
version in `package.json`, on a commit that is on main. A version with a hyphen in
it is marked as a pre-release. To check a download
against the list, run `sha256sum -c --ignore-missing SHA256SUMS.txt` (on macOS
`shasum -a 256 --ignore-missing -c SHA256SUMS.txt`) in the folder that holds
both, or compare what `Get-FileHash` prints in PowerShell. The list names all
three installers; `--ignore-missing` passes over the ones you did not download.

The installed app has the licences of what it is built from in the `licenses`
folder of its resources. Electron's and Chromium's own come with it too: beside
the program on Windows and Linux, in the app's resources on macOS.

## How it is put together

| Folder | Runs in | Does |
|---|---|---|
| `src/main` | Electron main process | Window, menu, file dialogs, reading and writing files, starts the engine process |
| `src/engine` | Electron utility process | Owns the DuckDB instance, runs scripts, reads the catalog |
| `src/preload` | Preload script | Hands the renderer a message port to the engine, and the few things it must ask the main process for: dialogs, files, the clipboard |
| `src/renderer` | Browser window | React shell, Monaco editor, grid |
| `src/shared` | All of them | Message types, and logic that needs no window to test: the `GO` batch splitter, completion, query plans, how values are shown and saved, which files can be opened |

The renderer talks to the engine directly over a message port, so result rows
do not pass through the main process, and a long query never blocks the window.

## Names

Query Workshop is an independent project. It is not affiliated with or endorsed by
the DuckDB Foundation or by Microsoft. DuckDB is a trademark of the DuckDB
Foundation; SQL Server is a trademark of Microsoft.

## License

MIT
