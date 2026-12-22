# Query Workshop guide

What Query Workshop does in detail, by subject. The [front page](../README.md) has the short version,
and the shortcuts are in its table and under Help > Keyboard Shortcuts.

- [Databases](#databases)
- [Object Explorer](#object-explorer)
- [Writing queries](#writing-queries)
- [Running queries](#running-queries)
- [Coming from SQL Server](#coming-from-sql-server)
- [Results](#results)
- [Saving results](#saving-results)
- [Execution plans](#execution-plans)
- [Files and query windows](#files-and-query-windows)
- [The window and the keyboard](#the-window-and-the-keyboard)
- [Closing](#closing)

## Databases

- In-memory DuckDB session on launch, no connect dialog. What you make in the `memory` database is
  gone when Query Workshop closes, which asks first when there are tables in it, and Object Explorer
  says "not saved" beside it. To keep it, right-click `memory` and choose Save to Database File, which copies it to a new
  database file. What an open transaction has not committed is not copied. DuckDB cannot copy some
  databases, such as one with a table whose rows refer to others of the same table: then nothing is
  saved, and Query Workshop says so
- Open Database, Open Database Read-Only and New Database, from the File menu or by right-clicking
  in Object Explorer; several files can be open side by side. Open Database Read-Only on a file that
  is open read-write already reopens it read-only, or says why it could not. New Database does not take the name of
  a file that is already there. A database you open puts the query window you opened it from in it,
  also when you have gone to another window while the file was opening, unless you chose another
  database for that window meanwhile, in its dropdown or with a USE, or it is running a query when
  the file is open. Of several files opened together, the window ends in the last one that opens
- A database dropdown per query window, as in SSMS; `USE` in a script moves it too. A new query
  window, and one for a script you open, starts in the database of the window you were in
- Right-click a database to reopen it read-only or read-write, or to detach it, which releases the
  file so other programs can open it. A database that a script attached with an encryption key or
  other `ATTACH` options is not reopened this way, since the app cannot repeat them: it is left as
  it is, and you are told to `DETACH` and `ATTACH` it again in a query window. If the file cannot be
  opened again either way, as when a network drive has dropped, the database stays listed as "not
  available" so you can try again
- A query never runs in a different database from the one its window shows: if that database is
  gone, or another file has been attached under its name since, nothing runs (or is saved) and the
  message says so, also in a window that has not run anything yet and in one that came back at
  launch, which remembers the file of its database. A database reopened read-only or read-write, or
  the same file opened again, is still the window's own; to run in another file attached under the
  name, pick another database in the window's dropdown and then that one again
- A file cannot be detached or reopened while a query is running or a query window has an open
  transaction, because DuckDB would keep the file locked
- The databases you had open are opened again, in the same mode, on the next launch; one whose file
  cannot be opened stays listed as "not available" until you try again, open its file again or
  forget it. This is for database files on this computer: one a script attached by address
  (`https://`, `s3://`, `md:`) is not opened again, and neither is one it attached with an
  encryption key or other `ATTACH` options, which the app cannot repeat

## Object Explorer

- Object Explorer lists databases, tables, views, columns and macros, and is refreshed after each
  run. A database that cannot be read, as when another program has it locked, says so in its place
  and does not keep the others from being shown
- The box at the top of Object Explorer shows only what has the text you type in its name; Ctrl+F in
  the tree goes to it. Typing letters in the tree goes to the next row that starts with them. What
  you open and close is remembered for the next launch, and a Tables folder that has more than 100
  tables when its first tables show starts closed; it is not closed or opened for you as tables are
  made or dropped
- Drag a database, table, view, column or macro into a query to write its name there, in quotes
  where it needs them, and with its database where its schema has the name of a database, which
  DuckDB would not know it by otherwise. Copy Name on the right-click menu, or Ctrl+C on the row,
  copies it
- Right-click a table or view in Object Explorer: Select Top 1000 Rows and Summarize run in a new
  query window; Script as CREATE, SELECT or DROP, and for a table Script as INSERT, writes the
  statement there for you to read first. Summarize is written out as the query DuckDB's SUMMARIZE
  runs, with DuckDB's own functions named in full, so a macro named min, avg or the like cannot
  answer in their place
- Macros made with `CREATE MACRO` are listed under each database's Macros folder, table macros
  marked as such; open one to see how it is called. Right-click it for Script as CREATE, SELECT or
  DROP. DuckDB's catalog does not keep a parameter's default, so Script as CREATE and SELECT ask
  DuckDB for it with a call no overload can take, which it turns down before it looks at the macro's
  body: nothing the macro reads is opened. When DuckDB will not say, the script says so at the top
- Temporary tables, views and macros work, but Object Explorer does not list them yet: they are
  private to the tab that made them.

## Writing queries

- Completion that knows your databases: tables and views after `FROM`, columns of the tables in the
  query (and after `alias.`), of the table that `ALTER TABLE`, `CREATE INDEX` or `COPY` names, and
  after `excluded.` in `ON CONFLICT DO UPDATE`, schemas and databases after a dot, DuckDB's
  functions and keywords, and your own macros, written with their schema when they are not in the
  main schema of the window's database, and with their database too when they are in another
  database. It also knows the columns of a query in `WITH` or in a subquery, from its select list,
  the aliases the select list gives in `WHERE`, `GROUP BY`, `HAVING`, `QUALIFY` and `ORDER BY` (those
  after `AS`, and a bare one that is no keyword), the columns `CREATE TABLE` defines in its `CHECK`,
  `PRIMARY KEY` and the like, and the types after `::` and `AS` of `CAST`, `date` and `uuid` among
  them. What fits where the cursor is comes first: `fr` and Tab after `SELECT *` gives `FROM`. Where
  a table is named, your tables come before the keywords that can stand there, such as `LATERAL`, so
  `l` and Tab after `FROM` gives `lineitem` if you have it. Tab takes a suggestion; Enter starts a new line,
  unless you have gone to a suggestion with the arrow keys, which it then takes. In a list that
  opened by itself it does so only where the word names something that is there and is not typed out
  whole yet: not where you may be typing an alias or the name of something new, as after `CREATE
  TABLE`, `WITH`, `CONSTRAINT` or `LAMBDA`, in `struct_pack(`, and at the names `UNPIVOT (v FOR n IN
  ...)` makes. Right after a table, or after an expression or `*` of the select list, where you may
  be typing an alias, the list opens by itself only for words such as `WHERE`, `JOIN` and `FROM`,
  from their second letter; Ctrl+Space opens it there too. After `SELECT DISTINCT ON (...)` comes
  the first expression of the select list, so the list opens there as after `SELECT`. A table or
  view whose schema has the name of a database is suggested with its database, as Copy Name writes
  it
- Format SQL (Shift+Alt+F, or Ctrl+K Ctrl+D) with DuckDB's own formatter, the one the DuckDB CLI
  ships with; formats the whole lines the selection is on if there is one, keeps `GO` lines, and
  leaves SQL that does not parse alone. A column block, or selections on lines next to each other,
  is formatted as one piece, and selections apart from each other each on their own; the status bar
  says how all of them went. A blank line in a block that starts at the left edge keeps it one
  piece, but a line too short to reach the block's left edge is left out of the block, which splits
  it there
- Format SQL gives exactly what DuckDB's formatter gives, including one thing worth knowing: an
  unquoted name that is also a keyword (`first`, `key`, `index`, ...) is upper-cased along with the
  keywords, so `select a as first` becomes `SELECT a AS FIRST` and the column is then called
  `FIRST`. Quote the name to keep its spelling.

## Running queries

- F5 or Ctrl+E runs the selection, or the whole script when nothing is selected. Running or
  cancelling from the toolbar leaves the keyboard in the editor
- Ctrl+Enter, or Execute Statement in the Query menu and on the editor's right-click menu, runs only
  the statement the cursor is in, marks it for a moment, and leaves the cursor where it is. With
  something selected it runs the selection, as F5 does. Between two statements it runs the one that
  ends on the cursor's line, or else the next one, so that it works from a comment above a
  statement too; after the last statement it runs the last
- Multi-statement scripts with one grid per result set, which share the height of the pane; `GO` is
  accepted as a batch separator. The `LINE` of an error is the line of the script, whichever batch
  or statement it is in and also when only a selection is run. Click it, or double-click the error,
  to put the cursor at the place, which is still found when you have edited lines above it. An error
  DuckDB gives no line for, such as a duplicate key, names the line its statement starts at, in a
  script of several statements. A
  query that also changes data, in its `WITH`, shows its rows as any other does. A `COMMIT` of a
  transaction that has failed is reported as the rollback DuckDB makes of it, and the script stops
  there. The results, the messages and the plans come back scrolled as they were left when you have
  looked at another tab of the pane or at another query window
- Cancel a running query (toolbar, Query menu, or Alt+Break)
- Messages tab with row counts and DuckDB's error text. It follows a running script, and shows the
  first error when it fails, from its first line where it is longer than the pane, unless you have
  scrolled it yourself. The last line is the time the run took. The status bar has that time too: it
  counts in seconds while a query runs, and then says `28 ms`, `1.96 s` or, from a minute on,
  `00:01:05`
- Running, or asking for a plan, closes the list of suggestions
- Under an error that a habit from SQL Server makes, such as `TOP 10`, `[name]` or `GETDATE()`, a line
  that starts with "Hint:" says how DuckDB has it. The hint is Query Workshop's, the rest DuckDB's
- Query tabs, each with its own connection (temporary tables stay per tab). Long queries in several
  windows do not keep another window, or Object Explorer, waiting to begin. A `*` after a tab's name
  marks changes that are not saved in its file, and a green triangle before it a query that is
  running. The status bar says "Open transaction" for as long as the window has one, or where it is
  narrow shows the ring the tab has (its tooltip says what it is). When an error or a cancel has made
  DuckDB abort the transaction, it says "Failed transaction" instead, in red, and Messages says so
  too: the changes made in it are lost, and nothing but `ROLLBACK` runs until it is ended. When
  there are more tabs than fit, the row scrolls, and the arrow at its end lists all of them
- If the database engine stops, Messages says how it ended, and so does the log (Help > Open Log
  Folder). When it stops, the query window you are in, those that were running and those that had a
  transaction open say so in Messages, and that the open transaction was rolled back, or, in one
  that was running, that it was unless the run had committed it already

## Coming from SQL Server

Plain queries, with their joins, groups and `WITH`, are written as for SQL Server. These are the
differences met first:

| In SQL Server | In DuckDB |
|---|---|
| `SELECT TOP 10 * FROM orders` | `SELECT * FROM orders LIMIT 10` |
| `[Order Details]` | `SELECT * FROM "Order Details"`. In brackets, `[id, quantity]` makes a list of values |
| `"Oslo"` as text, where the server is set to take it | `'Oslo'`. Double quotes are for names only |
| `city = 'oslo'` also finds Oslo, on most servers | `city ILIKE 'oslo'`. `=` and `LIKE` tell capitals from small letters |
| `first_name + ' ' + last_name` | `first_name \|\| ' ' \|\| last_name` |
| `ISNULL(city, 'none')` | `coalesce(city, 'none')` |
| `GETDATE()` | `now()`, or `current_date` for the date alone |
| `DATEADD(day, 7, ordered)` | `ordered + INTERVAL 7 DAY` |
| `DATEDIFF(day, ordered, GETDATE())` | `datediff('day', ordered, current_date)`, with the unit in quotes |
| `CONVERT(varchar, id)` | `CAST(id AS VARCHAR)` or `id::VARCHAR`; there is `TRY_CAST(city AS INTEGER)` too |
| `IIF(quantity > 1, 'many', 'one')` | `if(quantity > 1, 'many', 'one')` |
| `CHARINDEX('s', city)` | `instr(city, 's')`, with what is looked for last |
| `7 / 2` is 3 | `7 // 2` is 3; `7 / 2` is 3.5 |
| `DECLARE @n int = 5`, then `@n` | `SET VARIABLE n = 5`, then `getvariable('n')` |
| `SELECT * INTO copied FROM orders` | `CREATE TABLE copied AS SELECT * FROM orders` |
| `SELECT * INTO #recent FROM orders` | `CREATE TEMP TABLE recent AS SELECT * FROM orders`, which only its query window sees |
| `BEGIN TRAN`, `COMMIT TRAN` | `BEGIN`, `COMMIT`. After an error in a transaction only `ROLLBACK` runs, and its changes are lost |
| `CROSS APPLY (SELECT id + 1 AS n) x` | `SELECT * FROM orders o, LATERAL (SELECT o.id + 1 AS n) x` |
| `sp_help 'orders'` | `DESCRIBE orders` |
| The schema `dbo` | The schema `main`, as in `SELECT * FROM main.orders` |

## Results

- Results grid that only renders the rows in view, and of a very wide result only the columns near
  it; nested values shown as JSON, with the numbers in them as numbers
- Select cells as in a spreadsheet: click, drag, Shift+click, the arrow keys, a column header, a row
  number, or the corner for everything. Ctrl+C copies, Ctrl+Shift+C copies with the column names;
  both are on the right-click menu too. Right-clicking a column header selects that column, unless
  it is in the selection already. With nothing selected nothing is copied, and the status bar says
  so. A NUL character is copied as `␀`, since on Windows a paste would stop at it. Edit > Select All
  selects all of what has the keyboard: the cells of a grid, the script in the editor, the messages
- Double-click a cell (or press Enter) to see its whole value: lists, structs, maps and JSON as a
  tree you can open and close, with the text in them in quotes, long text in full
- Results are capped at 200,000 rows per result set for now; a line under the grid, the row count in
  the status bar (a + after the number, which is all the bar shows where it is narrowest) and the
  Messages tab say so when a result is cut off. The rest of a query is then
  stopped; a statement that changes data is run to its end, so that its change is made in full. Save
  Results As to CSV, tab-separated text or JSON saves what the grid holds, so a result that was cut
  off is saved cut off, and the status bar says so until your next action (its tooltip has the whole
  text where the bar has no room for it); the same goes for the rows of a query that was cancelled
  while they were arriving.

## Saving results

- Save Results As (right-click a grid, or the File menu) writes the grid to CSV, tab-separated text
  or JSON, going by the file name you give: `.json` is one array of objects, `.jsonl` or `.ndjson`
  one object per line, `.tsv`, `.tab` or `.txt` tab-separated, and any other name CSV.
- A CSV file starts with the mark that tells Excel it is UTF-8, except where the name of its first
  column has to be in quotes, as `round(x, 2)` has, since DuckDB would then read the columns wrong.
  A name or value with a `#` in it is put in quotes, as DuckDB does, so that it is not read as a
  comment.
- In JSON, a FLOAT or DOUBLE that is infinite or not a number is written as `Infinity`, `-Infinity`
  or `NaN` without quotes, as DuckDB writes it, so DuckDB reads the column back as numbers; so is
  one inside a JSON value, however DuckDB had it spelled (`nan`, `inf`, `-NaN` and the like). Strict
  JSON has no way to write these, so some other programs refuse such a file (the grid and Copy keep
  them in quotes).
- A name ending in `.gz` or `.zst` is refused, since what is written is not compressed and could not
  be read back under that name.
- Name it `.parquet` or `.parq` and DuckDB runs the query again and writes all of its result as
  Parquet, each column with the type it has where Parquet has that type. Where it has not, the
  column is written as the nearest type it has: a HUGEINT or UHUGEINT (which is what the sum of a
  BIGINT column is) as DECIMAL(38,0), with every digit kept, and a number of more than 38 digits is
  not saved at all rather than saved wrong; an INTERVAL as VARCHAR, since Parquet's own keeps whole
  milliseconds only and no negative ones; an ENUM, BIT or BIGNUM as VARCHAR; a UNION as a STRUCT; a
  TIMESTAMP_S or TIMESTAMP_MS as TIMESTAMP; an array of fixed length as a list; and a TIME WITH TIME
  ZONE as the same time in UTC.
- Saving over a file that is there keeps who may read and change it, and where the name is a link,
  the file it leads to is written. A file that is read-only, or that another program has open and
  does not share, as Excel does, is refused before any work is done
- Saving as Parquet runs the query again and saves all of it.
- That is refused once the query window is in another time zone than when the query ran, which could
  change the instants, dates and hours. It is also refused once temporary tables, views or macros
  have been made, replaced or dropped in the window since the query ran, because DuckDB looks in
  those first; once a variable has been set or reset with `SET VARIABLE` in the window, which
  `getvariable()` would read; once a setting that changes what a query gives has another value, such
  as `default_order`, `default_null_order`, `default_collation` or `integer_division`, some of which
  hold for every query window; and once a database the query could read has been detached and
  another attached under its name. The message names a changed setting and says how to set it back.
  A database file reopened read-only or read-write is still the same database. A query that takes
  numbers from a temporary sequence cannot be saved as Parquet, which is only found out by running
  it: the sequence has moved on by then.

## Execution plans

- Graphical query plans, as in SSMS: Ctrl+L draws the estimated plan without executing the
  statements. It plans nothing while the query window has a transaction open, because a statement
  that cannot be planned would make DuckDB abort the transaction and lose its changes; commit it or
  roll it back first. The status bar then says so, and the results stay. With Include Actual
  Execution Plan on (Ctrl+M), each query you execute also shows its plan with the rows and
  time of every operator. "Slowest" above such a plan goes to the operator that took the most time. A large plan zooms with the buttons beside that, or with Ctrl
  and the mouse wheel (Cmd or Ctrl on macOS), Fit shows all of it, and dragging its background moves
  it.
- To plan a script, DuckDB still opens the files and contacts the addresses the script names, so an
  estimated plan is not a safe way to look at a script from someone else. A statement with a `PIVOT`
  that does not list its values with `IN` gets no estimated plan, because DuckDB has to run a query
  for those values before it can plan it: Messages says so, and the rest of the script is planned
- Your own DuckDB profiling settings, `profiling_coverage` included, are put back when the run ends,
  and Query Workshop's own queries do not take the place of your last query's profile in your
  profile file. The one exception is a statement that changes the profiling settings themselves:
  under `profiling_coverage = 'all'` the file then holds Query Workshop's look at the new settings
  in place of that statement's profile, until your next query. If DuckDB cannot write the plan of a
  statement, as when something cleans the temporary folder during the run, the statement is still
  reported as run, with what it changed kept, and the rest of the script runs without plans.

## Files and query windows

- Open (Ctrl+O) takes `.sql` files, data files and database files; Save (Ctrl+S) and Save As
  (Ctrl+Shift+S) write the query window to a `.sql` file. A window on a file is named after it,
  shows `*` while it has unsaved changes, and asks before it closes with them. A file keeps the
  encoding (UTF-8, with or without a mark, or UTF-16) and the line endings it came in; one that
  mixes line endings is saved with the kind most of its lines have. Only a plain file is opened as a
  script: a device, a pipe or a folder, or a link to one, is refused, and so is a file larger than
  64 MiB, even one that grows past that while it is being read
- A file that another program changed is not saved over without asking: Overwrite keeps the text in
  the window, and Reload from Disk takes what the file holds now. Undo brings the replaced text
  back. When you come back to Query Workshop or open the file again, a window with no changes of its
  own shows the file as it is now, and the status bar says so; when you start the app, it just shows
  it. One with unsaved changes keeps them, and so does one with text selected that the new text
  would change. One whose file is found empty, as a file is while a program writes it again, keeps
  its text too, also when you start the app: the status bar says so once, and saving asks which
  text to keep. Where Reload from Disk changes the text that was selected, the selection is let go,
  and the next F5 runs nothing but says so: F5 again runs the whole script
- A save that fails part-way, as on a full disk or a network drive that drops, puts back what the
  file held, and removes a file the save was making anew (one that had been deleted, or a new name
  given to Save As). If even that fails, the status bar says the file may now be incomplete, and the
  query window keeps its text as unsaved changes, also if you undo them, until a save succeeds. If
  Query Workshop is stopped while it saves, the query window comes back at the next launch with its
  text as unsaved changes, rather than showing the file, and the next save asks before it writes
  over the file, saying that the save that was stopped may be what changed it. Only a save stopped
  at the very moment it begins may go unnoticed, before the note that it is under way has reached
  the disk. A file over 64 MiB, which only Save As can write over, is not kept while it is written,
  so a failed save over one leaves it incomplete, and the status bar says so
- Saving to a name that is a link to a file that is gone makes the file the link leads to. A file
  that another query window is on, or is still being saved to, cannot be saved to with Save As;
  opening it goes to that window
- File > Open Recent lists the last ten scripts and database files you opened or saved; a database
  that was open read-only is opened read-only again from there
- Query text is saved as you type and restored on the next launch, whether or not it is in a file; a
  query that was never saved to a file closes without asking about its text. File > Reopen Closed
  Query (Ctrl+Shift+T) brings back the one closed last, and then those before it, up to 20 of them,
  until Query Workshop closes: one that was never saved with the text it had, and a script from its
  file, or with the text it had if the file is gone, each in the database it was in. Closing a query
  window that is running a query or saving results, or that has an open transaction, asks first,
  since the query would be cancelled and the transaction rolled back
- Drag `.sql` files onto the window to open them; drag CSV, TSV, JSON or Parquet files onto the
  window to get a new query window with a `SELECT * FROM system.main.read_csv('...') LIMIT 1000`
  query for each, already run (the full name means a database you have open cannot put a `read_csv`
  of its own in place of DuckDB's); drop a DuckDB database file to open it. Line-delimited JSON
  (`.jsonl`, `.ndjson`) and `.parq` count too, and so do CSV, TSV and JSON files compressed with
  gzip or zstd (`.csv.gz`, `.json.zst`)
- `.sql` and database files given on the command line, or through "Open with", are opened, also when
  Query Workshop is already running. A database opened this way, or with a double-click, is opened
  read-write, even if it was open read-only last time. If it is open read-only already, as it is
  when it was still open read-only when Query Workshop last closed, it is reopened read-write, and
  the status bar says so. This does not happen if you opened it read-only, or made it so, since
  Query Workshop started, other than with an ATTACH in a script. The installers register Query
  Workshop for `.duckdb` and `.ddb` databases: on Windows the installer makes it the default app for
  them, and on macOS and Linux it is offered under "Open with" for them and for `.sql` scripts too.
  On Windows it is not registered for `.sql`, so that it does not take over the app those scripts
  open in. It is not registered for `.db`, which many other programs use. On Linux, `.duckdb` files
  are offered to it only where the tool that integrates the AppImage installs the file type it
  carries

## The window and the keyboard

- Ctrl+Tab and Ctrl+Shift+Tab move between query tabs. F6 and Shift+F6 go from the editor to the
  results, to Object Explorer and round again. In the editor Tab indents, so to leave the editor
  with the keyboard press Ctrl+Shift+M: Tab and Shift+Tab then move to the rest of the window, and
  the status bar says so, until Ctrl+Shift+M is pressed again. Ctrl+Shift+M, and the keys of Find,
  Replace, Go to Line and Toggle Line Comment, work from wherever the keyboard is, and take it to the
  editor; but Ctrl+F in Object Explorer goes to its filter. On the query tabs themselves the
  arrow keys, Home and End move to another tab, and Delete closes the one that has the keyboard. The
  splitters beside Object Explorer and above the results take the keyboard too: the arrow keys move
  them, and Home and End make the pane as small or as large as it goes. In a grid, Alt+Right and
  Alt+Left widen and narrow the column of the active cell. Shift+F10 or the Menu key opens the
  right-click menu of the row the keyboard is on in Object Explorer, or of the active cell in a
  grid, on macOS too. When that row goes, as after Detach, the keyboard moves to the row next to it,
  or the one it was under.
- On macOS the shortcuts above are pressed with Cmd where they say Ctrl (Cmd+O, Cmd+L, Cmd+K Cmd+D
  and so on), with these exceptions: Ctrl+Tab and Ctrl+Shift+Tab stay as they are, and so does
  Ctrl+Shift+M; Include Actual Execution Plan is Cmd+Shift+M, because Cmd+M minimizes the window;
  Close Query is Cmd+W; on the query tabs the key labelled delete closes the one that has the
  keyboard, as Delete does; and since a Mac keyboard has no Break key, a query is cancelled from the
  toolbar or the Query menu.
- What went wrong is said in the status bar, with the reason first. Click it to read all of it, and
  to copy it
- Dark mode: the button at the right-hand end of the toolbar, or View > Dark Mode, switches the
  whole window to dark and back: the editor, grids, plans, the right-click menus and the value
  viewer. Open, Save and the other dialogs the system draws go with it on macOS; on Windows and
  Linux they keep the system's own colours. It starts light, whatever the system uses, and keeps
  your choice for the next launch

## Closing

- Closing Query Workshop asks first if a query is running, results are being saved, a database file
  is being opened or closed, a query window has an open transaction, the `memory` database has
  tables, or there are changes too large to keep for the next launch, and also when the window is too busy to say; otherwise it closes
  without a word
- Tables in `memory` are not asked about once all of it is saved with Save to Database File, until
  something there may have changed again. "Don't ask again about tables in memory" has closing leave them
  out from then on. To be asked again, delete `memory-question.json` from the folder Query Workshop
  keeps its settings in: `%APPDATA%\Query Workshop` on Windows, `~/Library/Application Support/Query
  Workshop` on macOS and `~/.config/Query Workshop` on Linux
- On the way out every database is closed properly, so what you committed is in the database file
  itself and not left in a `.wal` file beside it. Writing a large database out of its `.wal` file
  can take a while; the window is hidden meanwhile, and Query Workshop waits for as long as the work
  goes on, up to ten minutes. A query that does not stop when it is cancelled is waited for a few
  seconds only. A script that is still being saved is finished first, for up to half a minute, and
  no other save is started once you have chosen to quit, so the file is not left with only part of
  its new text. A database that is still being opened when you quit is finished first, and the
  databases that were already open are written out before that.
- When Windows shuts down or signs you out, Query Workshop holds it back while it does this; if
  Windows ends it anyway, a `.wal` file can be left, and DuckDB takes it in the next time the
  database is opened.
- A results file that was still being saved is thrown away; on a drive that has stopped answering
  that is waited for half a minute at most. What could not be removed, or was left when the app was
  ended, is removed the next time Query Workshop starts or, if its drive is away then, at a later
  start within 90 days. On Windows, complete results that were just being copied over an existing
  file are kept: that file may have only part of them, and all of them are next to it, as `sales
  (complete).csv`
