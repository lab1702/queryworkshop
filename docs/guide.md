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
  says "in memory" beside it. To keep it, right-click `memory` and choose Save to Database File,
  which copies it to a new database file and says so in the status bar: the query window it opens
  for that is in the file, and your other windows are still in `memory`. The name suggested for the
  file is `memory.duckdb`, which is open as `memory_2` while there is a `memory`. It always makes a
  new file. To add a table to one you saved before, open that file and run
  `CREATE TABLE saved.t AS FROM memory.t`, with the name Object Explorer shows for the file and that
  of the table. What an open transaction has not committed is not copied. DuckDB cannot copy some
  databases, such as one with a table whose rows refer to others of the same table: then nothing is
  saved, and Query Workshop says so. DuckDB leaves triggers out of the copy; Query Workshop makes
  them again in the file once the rows are there, and says which ones it could not. A
  `COPY FROM DATABASE` you run yourself does not have them. One that DuckDB would stop on, with all
  that is in memory lost, is not run, and neither is that of Save to Database File: that is where a
  type is made of another type that comes after it by name. Messages then has the statements that
  make the type again without the other one or, where a table uses it, that copy the tables one by
  one
- Open Database, Open Database Read-Only and New Database, from the File menu or by right-clicking
  in Object Explorer; several files can be open side by side. Open Database Read-Only on a file that
  is open read-write already reopens it read-only, or says why it could not. New Database does not
  take the name of a file that is already there. A data file you choose in Open Database, such as a
  CSV file or an Excel workbook, is shown in a new query window as Open shows it. A database you
  open puts the query window you opened it from in it, also when you have gone to another window
  while the file was opening, unless you chose another database for that window meanwhile, in its
  dropdown or with a USE, or it is running a query when the file is open. Of several files opened
  together, the window ends in the last one that opens. Object Explorer goes to the database you open
  and marks it
- A database dropdown per query window, as in SSMS; `USE` in a script moves it too. Its tooltip has
  the path of the file, and it says "not available" after a database that is not open. A new query
  window, and one for a script you open, starts in the database of the window you were in. After a
  `USE` of a schema, as `USE shop.sales`, the status bar says `shop.sales`; a new query window, and
  any window at the next launch, starts in the schema `main`
- Right-click a database to reopen it read-only or read-write, or to detach it, which releases the
  file so other programs can open it. Query windows that are in a database you detach stay in it,
  and the status bar says how many there are: they run nothing until you open the file again, or
  pick another database for them. With the file open they go on in the schema they were in, also
  where the file has another name now and you pick that for them. Where they cannot, as when the
  schema has been dropped meanwhile, the next run is refused and says so, and the one after it runs
  in the main schema. A database you detach is not opened again at the next launch. A database that
  a script attached with an encryption key or other `ATTACH` options is not reopened this way, since
  the app cannot repeat them: it is left as it is, and you are told to `DETACH` and `ATTACH` it
  again in a query window. If the file cannot be opened again either way, as when a network drive
  has dropped, the database stays listed as "not available" so you can try again. A database in
  memory that a script attached can be detached too, which asks first when it has tables, as they
  are lost with it
- A query never runs in a different database from the one its window shows: if that database is
  gone, or another file has been attached under its name since, nothing runs (or is saved) and the
  message says so, also in a window that has not run anything yet and in one that came back at
  launch, which remembers the file of its database. A database reopened read-only or read-write, or
  the same file opened again, is still the window's own; to run in another file attached under the
  name, pick another database in the window's dropdown and then that one again
- A file cannot be detached or reopened while a query is running or a query window has an open
  transaction, because DuckDB would keep the file locked. The transaction may be in a window that is
  in another database, so the message names the windows that have one
- The databases you had open are opened again, in the same mode, on the next launch; one whose file
  cannot be opened stays listed as "not available" until you try again, open its file again or
  forget it. This is for database files on this computer: one a script attached by address
  (`https://`, `s3://`, `md:`) is not opened again, and neither is one it attached with an
  encryption key or other `ATTACH` options, which the app cannot repeat. A file that is encrypted
  cannot be opened from the File menu, which has no place for its key: run
  `ATTACH 'path' (ENCRYPTION_KEY '...')` in a query window
- A database file with a `.wal` file beside it that does not fit it, as when a backup was put back
  next to the `.wal` file of the database that was there before, is not opened where that would stop
  the database engine, and with it every other database. The message names the `.wal` file, and
  neither file is changed. Move that file to another folder and open the database again, and it opens
  without the changes in it. An `ATTACH` you type is not looked at first: the engine then stops, as
  described under "If the database engine stops"

## Object Explorer

- Object Explorer lists databases, tables, views, columns and macros, and is refreshed after each
  run. What a query window has not committed yet is not in it, and Refresh says so. `memory` comes
  first, then the other databases by name, and what is in them is by name too, whatever the case. F5
  refreshes it while the keyboard is in it, as in SSMS, to show what another program has changed;
  Ctrl+E runs the script from there too. A database that cannot be read, as when another program has
  it locked, says so in its place and does not keep the others from being shown; until it can be
  read, new keys and indexes of the others are not shown, and an index you drop there stays listed.
  In a database that is not DuckDB's own, as a SQLite file, a table you drop and make again under
  the same name then stays listed with its old keys and indexes too
- A column says whether it is in the primary key (PK), which table a foreign key of it is to (`FK ->
  sales.customer`), whether it is unique and whether it is generated, and then its type. Its
  default, its CHECK constraints and the UNIQUE ones with other columns are in its tooltip. A
  table's indexes are in a folder after its columns, and its triggers in one after that. A database
  that has sequences, types made with `CREATE TYPE`, or schemas besides `main`, has a folder for
  each, so that a schema with nothing in it yet is seen as well. What `COMMENT ON` says of a table,
  column, view, macro, index, sequence or type is in the tooltip of its row, after the whole text of
  the row where that does not fit. DuckDB does not list the columns of some views, as those of a
  SQLite file, which is said in their place. A folder says how many are in it, as Tables (153), and
  Refresh is on its right-click menu too
- The box at the top of Object Explorer shows only what has the text you type in its name; Ctrl+F in
  the tree goes to it. A table is also found by its columns, indexes and triggers. A name can be
  typed or pasted as SQL has it, in quotes or not and with its schema and database, as in
  `warehouse.sales."Order Details"`, and `orders.am` finds the columns of `orders` that start with
  `am`. A database is found by its own name, with all that is in it. The row you clicked or went to
  last stays marked, more faintly while the keyboard is elsewhere. Typing letters in the tree goes
  to the next row that starts with them, and Page Up and Page Down go a page at a time. What you
  open and close is remembered for the next launch, and a Tables folder that has more than 100
  tables when its first tables show starts closed; it is not closed or opened for you as tables are
  made or dropped
- Drag a database, schema, table, view, column, index, trigger, sequence, type or macro into a query
  to write its name there, in quotes where it needs them, and with its schema and database where
  DuckDB would not know it by its name alone in that query window: with its database where that is
  not the window's, or where its schema has the name of a database, and `main.orders` for a table of
  `main` while the window is in another schema. Copy Name on the right-click menu, or Ctrl+C on the
  row, copies it. A database file, also one that is not available, has Copy Full Path and Open
  Containing Folder there too
- Right-click a table or view in Object Explorer: Select Top 1000 Rows and Summarize run in a new
  query window; Script as CREATE, SELECT or DROP, and for a table Script as INSERT, writes the
  statement there for you to read first. Script as CREATE has a table's indexes and triggers too,
  and what `COMMENT ON` says of the table or view, its columns and its indexes. To change a view,
  use Script as CREATE OR REPLACE, which runs while the view is still there; the comments on it and
  its columns, which DuckDB drops with the old view, are set again at the end. Neither opens a file
  or contacts an address that the view reads, except for a view in a SQLite file, where DuckDB itself
  does so as soon as it lists the views of the file. Where the comments then depend on a name that only
  DuckDB could tell by doing so, the script says so. Summarize is written
  out as the query DuckDB's SUMMARIZE runs, with DuckDB's own functions named in full, so a macro
  named min, avg or the like cannot answer in their place
- An index, trigger, sequence, type or schema has Script as CREATE and Script as DROP. That of a
  sequence that has been used starts with the value that comes next, and says so; that of one with no
  value left starts from its first value again, and says that
- Macros made with `CREATE MACRO` are listed under each database's Macros folder, table macros
  marked as such; open one to see how it is called. Right-click it for Script as CREATE, CREATE OR
  REPLACE, SELECT or DROP; the first two set its comment again too. DuckDB's catalog does not keep a
  parameter's default, so Script as CREATE and SELECT ask DuckDB for it with a call no overload can
  take, which it turns down before it looks at the macro's body: nothing the macro reads is opened.
  When DuckDB will not say, the script says so at the top
- Temporary tables, views and macros work, but Object Explorer does not list them yet: they are
  private to the tab that made them. Completion knows the tables and views there. A table of `main`
  is dragged and copied with its database, as `shop.main.orders`, into a query window that has a
  temporary table of the same name, as DuckDB takes `orders` and `main.orders` for that one

## Writing queries

- Completion that knows your databases: tables and views after `FROM`, columns of the tables in the
  query (and after `alias.`), of the table that `ALTER TABLE`, `CREATE INDEX` or `COPY` names, and
  after `excluded.` in `ON CONFLICT DO UPDATE`, schemas and databases after a dot, DuckDB's
  functions and keywords, and your own macros, written with their schema when they are not in the
  main schema of the window's database, and with their database too when they are in another
  database. It also knows the columns of a query in `WITH` or in a subquery, from its select list,
  the aliases the select list gives in `WHERE`, `GROUP BY`, `HAVING`, `QUALIFY` and `ORDER BY`
  (those after `AS`, and a bare one that is no keyword), the columns `CREATE TABLE` defines in its
  `CHECK`, `PRIMARY KEY` and the like, and the types after `::` and `AS` of `CAST`, `date` and
  `uuid` among them, before any other word. In `USING (` of a join it lists columns only, those both
  tables have first, and after `SET`, `RESET` and `PRAGMA` DuckDB's settings, with what each is for.
  What fits where the cursor is comes first: `fr` and Tab after `SELECT *` gives `FROM`. That is so
  too where the letters typed are the whole name of a function: `ord` gives `ORDER` after a
  condition, and `order_date` after `WHERE` if the table has that column. A table
  outside the main schema is found by its own name as well as by its schema: `reg` and Tab after
  `JOIN` gives `sales.regions`. In a select list whose `FROM` is not written yet, the columns are
  not known: only what starts with the letters typed is listed there, and nothing by itself once the
  word is the name of a column of some table, so Tab puts no function in its place. Ctrl+Space still
  lists them. Where a table is named, your tables come before the keywords that can stand there,
  such as `LATERAL`, so `l` and Tab after `FROM` gives `lineitem` if you have it. Tab takes a
  suggestion. In a list that opened by itself, and that you have not moved in with the arrow keys, it
  gives white space as usual after a word typed out whole, as `from`, `int` or the name of a table; a
  function gets its brackets. Enter starts a new line, unless you have gone to a suggestion with the
  arrow keys, which it then takes. In a list that opened by itself Enter does so only where the word
  names something that is there and is not typed out whole yet: not where you may be typing an alias
  or the name of something new. Where you name something new no list opens by itself, so Tab after
  the name is white space: after `CREATE TABLE`, `WITH`, `CONSTRAINT` or `LAMBDA`, at the columns of
  `CREATE TABLE` and `ALTER TABLE t ADD`, in `struct_pack(`, and at the names
  `UNPIVOT (v FOR n IN ...)` makes. Only the words that can stand there in place of a name are
  listed, from their third letter: `PRIMARY`, `CONSTRAINT` and the like among the columns, `COLUMN`
  after `ADD`, and `RECURSIVE` after `WITH`, as well as the `IF` of `IF NOT EXISTS`. Ctrl+Space opens the full list
  there. Right after a table, or after an expression or `*` of the select list, where you may be
  typing an alias, the list opens by itself only for words such as `WHERE`, `JOIN` and `FROM`, from
  their second letter; Ctrl+Space opens it there too. After `SELECT DISTINCT ON (...)` comes the
  first expression of the select list, so the list opens there as after `SELECT`. A table or view
  whose schema has the name of a database is suggested with its database, as Copy Name writes it
- A column that more than one table of the query has is listed once for each, as `o.customer_id` and
  `c.customer_id`, since DuckDB would not know which one the name alone means. After a join with
  `USING` or a `NATURAL` one it is a single column again. Columns that start with what is typed
  themselves come before one of which only the table does: `ord` is `order_date` before
  `orders.customer_id`, but right after `ON`, where the column both tables have is first. The one
  that the query groups by comes before the others of its name, and in `ORDER BY` the name alone comes
  first where the select list has that column, as DuckDB then takes it for that one. `ORDER BY` after a
  `UNION` has the plain names. In the columns `INSERT INTO t (` lists, and
  before the `=` in `UPDATE t SET`, only the columns of `t` that are not named yet are offered
- Type `"` for a name that needs quotes, and the columns, tables, schemas and databases whose names
  fit are listed. Tab puts the whole name in the quotes. A dot after a struct column lists its fields,
  and one after such a field the fields in that
- The options of `COPY`, and those of `read_csv`, `read_parquet` and the like after the file, are
  listed in the brackets, less those already given: `he` and Tab gives `header = `. After `USE` come
  the databases and the schemas of the one the window is in
- The columns of a file, as in `SELECT * FROM 'orders.csv'`, are known once a run of the query window
  has read it, until the window is closed. They are listed wherever the file is written the same way
  in that window, with the same options, and are looked up again at each run that reads it. Nothing is
  opened just to suggest something: the columns of a file that no run has read are not known, nor are
  those of a file at a web address or on a network path, which would have to be fetched again
- After `USE sales`, where DuckDB looks in the schema `sales` first, completion writes the tables,
  views and macros of `main` with their schema as well, as `main.orders`, and lists those of
  `sales` before them. The temporary tables and views of a query window, with their columns, are
  suggested in that window alone, from the end of the run that made them, and come before the other
  tables, as they do in DuckDB
- Help with a function's arguments: beside its name in the list are its parameters, and once its
  bracket is open (typed, or written by Tab) a hint shows them with their types, the one you are at
  marked, what the function does and an example. Up and Down page through the ways to call it, where
  there are several; those that differ only in types are one. Down after the last closes the hint,
  as Escape does, and Ctrl+Shift+Space (Cmd+Shift+Space on macOS) shows it again. Your own macros
  have it too. A function with many options, such as `read_csv`, has them listed below it. On the
  first lines of a script the hint is the call alone while you type a name or the list of
  suggestions is open, as the list would cover more. The hint is not there inside a string or a
  comment
- Rest the mouse on a name to see what it is: a column's type and table, a table's or view's database
  and schema, what an alias stands for, or how a function is called. Ctrl+K Ctrl+I (Cmd+K Cmd+I on
  macOS) shows it for the name at the cursor, and closes the list of suggestions
- Brackets and quotes are closed as you open them, but not inside a string, a comment or a name in
  quotes, where they are characters like any other. Type the closing one yourself if you like: it
  takes the place of the one that is there, also when that has moved to a later line, and a bracket
  alone on its line goes under the line it was opened on. That is so until the cursor leaves the
  brackets or quotes, from when on what you type is added; Undo takes you back into them. After Tab
  has written `count()`, a `(` typed next is the one that is there already, and so is a `"` typed
  after Tab has completed a name you began with one
- Drag with Alt held (Option on macOS) to select a column block, as in SSMS. Ctrl+click (Cmd+click on
  macOS) adds a cursor, and Alt+click (Option+click on macOS) on a web address in a script opens it in
  the browser. A double-click selects the word under the mouse
- Ctrl+Shift+U and Ctrl+Shift+L (Cmd+Shift+U and Cmd+Shift+L on macOS), or Make Uppercase and Make
  Lowercase in the Edit menu, change the case of the selection, or of the word at the cursor when
  nothing is selected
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
- When something could not be formatted, the status bar names the line and the reason. Click it to
  read all of it, with the place marked under the line; its `LINE` goes there, also when another query
  window is in front by then
- F1 lists the commands of the editor and those of the menus, each with its key: type a part of its name.
  It is also where a command that is in no menu can be found, such as Sort Lines Ascending. Make
  Uppercase and Make Lowercase are called Transform to Uppercase and Transform to Lowercase there. Of
  the menus it leaves out Cut, Copy, Paste and Delete, the files of Open Recent, Toggle Full Screen,
  Toggle Developer Tools and Exit, and what only the menus of macOS have
- F8 and Shift+F8 go to the next and the previous error that is underlined in the script, and show what
  is wrong there
- Alt+Z, or View > Word Wrap, wraps lines that are longer than the editor is wide, and shows them on
  one line again. It is so for all query windows, and stays so for the next launch. On macOS it has no
  key, as Option+Z types a letter on some keyboards: it is in the View menu and in the F1 list
- Ctrl and the mouse wheel (Cmd or Ctrl on macOS) make the text of the queries larger or smaller, and
  so does View > Query Text Size, which has Normal too. That size is kept for the next launch. Zoom
  Window In and Out, in the same menu, are for everything in the window, as are Ctrl+Plus and Ctrl+-,
  also without Shift and on the number pad; Ctrl+0 takes the window back to its normal size

## Running queries

- F5 or Ctrl+E runs the selection, or the whole script when nothing is selected. In Object Explorer
  F5 refreshes that instead. Running or cancelling from the toolbar leaves the keyboard in the
  editor
- Ctrl+Enter, or Execute Statement in the Query menu and on the editor's right-click menu, runs only
  the statement the cursor is in, marks it for a moment, and leaves the cursor where it is. With
  something selected it runs the selection, as F5 does. With only blanks selected, or in an empty
  window, neither runs anything, and the status bar says so. Between two statements it runs the one
  that ends on the cursor's line, or else the next one, so that it works from a comment above a
  statement too; after the last statement it runs the last. A statement goes up to its semicolon,
  also when that is on a line of its own. A semicolon in front of the next statement on its line, as
  in `;WITH`, goes with that one, and so do the lines above it. In a text box, such as Find in
  Results, the key runs nothing
- Multi-statement scripts with one grid per result set, which share the height of the pane: a small
  result has the height its rows need and a large one the rest. Two or three all show at least their
  header and a few rows; of more than three each has a height to work in, and the pane scrolls. `GO`
  is accepted as a batch separator. The `LINE` of an error is the line of the script, whichever
  batch or statement it is in and also when only a selection is run. Click it, or double-click the
  error, to put the cursor at the place, which is still found when you have edited lines above it.
  In the editor the place is underlined, and says what is wrong when you point at it, until you edit
  it or start the next run or plan. An error without a place of its own is not underlined. An error
  DuckDB gives no line for, such as a duplicate key, names the line its statement starts at, in a
  script of several statements. A query that also changes data, in its `WITH`, shows its rows as any
  other does. A `COMMIT` of a transaction that has failed is reported as the rollback DuckDB makes
  of it. The results, the messages and the plans come back scrolled as they were left when you have
  looked at another tab of the pane or at another query window
- An error stops the script: nothing after it is run, in its own batch or in those after a `GO`, and
  Messages says so where something was left out. With a syntax error, none of its batch is run
- Cancel a running query (toolbar, Query menu, or Alt+Break). The status bar says "Cancelling
  query…" from then until it has stopped, which takes DuckDB some seconds in a few operations. A
  query that has not stopped after ten seconds may never do so, as one that reads a damaged
  workbook: the status bar then has a button that restarts the database engine, and so does
  cancelling again; use it before you close that query window, as the query otherwise goes on until
  the app is closed. It asks first, and says what is lost: tables in memory, temporary tables and
  variables, open transactions, and the other queries that are running. Your database files are
  opened again afterwards, and the text and the results of every query window stay. For a script of
  several statements Messages says at which of them it stopped; click the line to go there. A
  `COMMIT` that has begun is not stopped: it goes through or fails as it would have, Messages says
  so, and only what comes after it in the script is not run
- The status bar says how far a query is once it has run for a second, as `42%`, where DuckDB can
  tell; in a script of several statements it is of the one under way, which is named by its line.
  DuckDB goes by how much of the data it has read, so what comes after that, such as a sort, can
  take longer than the number suggests. It shows none for queries it cannot judge
- Where a script gives more than one row count, each in Messages is followed by the line its
  statement starts at. Click that to go there, as from an error; with the keyboard, Tab goes to the
  first of them, the up and down arrows between them, and Enter to the statement
- Messages tab with row counts and DuckDB's error text. It follows a running script, and shows the
  first error when it fails, from its first line where it is longer than the pane, unless you have
  scrolled it yourself. The last line is the time the run took. The status bar has that time too: it
  counts in seconds while a query runs, and then says `28 ms`, `1.96 s` or, from a minute on,
  `00:01:05`
- Right-click in Messages to copy what is selected or all of it, to select all, and on a message that
  names a line to go there
- Running, or asking for a plan, closes the list of suggestions
- Under an error that a habit from SQL Server makes, such as `TOP 10`, `[name]`, `GETDATE()` or no
  semicolon between two statements, a line that starts with "Hint:" says how DuckDB has it, or may
  have it. So it does for a CSV file that is not in UTF-8 or whose rows differ in length, with the
  first line that does where it is known, for an Excel workbook that DuckDB does not read as it is,
  and for a change that another transaction is in the way of, where it names the query windows that
  have one open. The hint is Query Workshop's, the rest DuckDB's
- A statement that ran can have a hint too, where DuckDB takes it for something else than SQL Server
  does: an `@id` in a statement that uses the column `id` elsewhere too, or that compares another
  column with it, an `UPDATE` that names its own table again in `FROM`, and a `COMMIT`, `ROLLBACK`
  or `BEGIN` on the last line that was taken for a name, for want of a semicolon before it. The
  status bar then says to see Messages. A `DELETE`, `UPDATE` or `MERGE` that has an `@id` and uses
  the column `id` elsewhere too, such as `WHERE id = @id`, `WHERE id IN (3, @id)` or `SET id = id +
  @id`, is not run, nor is one with a function of that name, such as `WHERE year(sold) = @year`, nor
  an `INSERT` that has it after `ON CONFLICT DO UPDATE`, and neither is the rest of its batch: `@id`
  is the absolute value of `id` in DuckDB, so that it would change other rows than you mean, often
  all of them, or give them other values. For a variable write `getvariable('id')`; if you do mean
  the absolute value, write `abs(id)`
- The path of a file that is not whole, such as `'data/sales.csv'`, starts from your home folder, and
  not from the folder of the script. When no file is found by such a path, a hint says where DuckDB
  looked, and after a `COPY ... TO` one Messages says where the file is
- Query tabs, each with its own connection (temporary tables stay per tab). Long queries in several
  windows do not keep another window, or Object Explorer, waiting to begin. A `*` after a tab's name
  marks changes that are not saved in its file, and a green triangle before it a query that is
  running, also when it runs again to be saved as Parquet. When a query ends while you are in
  another window, its tab has a mark until you go to it: a tick when it was executed, and an
  exclamation mark in a red disc when it had errors. A query you cancelled leaves none. The status
  bar says "Open transaction" for as long as the window has one, or where it is narrow shows the
  ring the tab has (its tooltip says what it is). When an error or a cancel has made DuckDB abort
  the transaction, it says "Failed transaction" instead, in red, and Messages says so too: the
  changes made in it are lost, and nothing but `ROLLBACK` runs until it is ended. When there are
  more tabs than fit, the row scrolls, and the arrow at its end lists all of them, each with its
  first line of SQL that is not a comment and its database
- If the database engine stops, Messages says how it ended, and so does the log (Help > Open Log
  Folder). When it stops, the query window you are in, those that were running and those that had a
  transaction open say so in Messages, and that the open transaction was rolled back, or, in one
  that was running, that it was unless the run had committed it already. So do those that had
  temporary tables, variables or another schema than main, which are gone with it, and each names
  the tables and the rest that were only in memory. The next query you run starts the engine again,
  and your database files are opened as before. It is also stopped when DuckDB meets an error after
  which it runs nothing more in any database: the error is in Messages, above what was lost

## Coming from SQL Server

Plain queries, with their joins, groups and `WITH`, are written as for SQL Server. These are the
differences met first:

| In SQL Server | In DuckDB |
|---|---|
| `SELECT 1` and `SELECT 2` on two lines, with nothing between them | `SELECT 1; SELECT 2`. Statements need a semicolon between them, or a line with `GO` |
| `SELECT TOP 10 * FROM orders` | `SELECT * FROM orders LIMIT 10` |
| `[Order Details]` | `SELECT * FROM "Order Details"`. In brackets, `[id, quantity]` makes a list of values |
| `"Oslo"` as text, where the server is set to take it | `'Oslo'`. Double quotes are for names only |
| `city = 'oslo'` also finds Oslo, on most servers | `city ILIKE 'oslo'`. `=` and `LIKE` tell capitals from small letters |
| `first_name + ' ' + last_name` | `first_name \|\| ' ' \|\| last_name` |
| `ISNULL(city, 'none')` | `coalesce(city, 'none')` |
| `GETDATE()` | `now()`, or `current_date` for the date alone |
| `DATEADD(day, 7, ordered)` | `ordered + INTERVAL 7 DAY` |
| `DATEDIFF(day, ordered, GETDATE())` | `datediff('day', ordered, current_date)`, with the unit in quotes; so in `datepart('year', ordered)` |
| `CONVERT(varchar, id)` | `CAST(id AS VARCHAR)` or `id::VARCHAR`; there is `TRY_CAST(city AS INTEGER)` too |
| `IIF(quantity > 1, 'many', 'one')` | `if(quantity > 1, 'many', 'one')` |
| `CHARINDEX('s', city)` | `instr(city, 's')`, with what is looked for last |
| `7 / 2` is 3 | `7 // 2` is 3; `7 / 2` is 3.5 |
| `DECLARE @n int = 5`, then `@n` | `SET VARIABLE n = 5`, then `getvariable('n')`. An `@id` left behind is no variable: it is `abs(id)`, and `id = @id` is so for every row but those below 0 |
| `SET @n = 6`, `SELECT @n = COUNT(*) FROM orders` | `SET VARIABLE n = 6`, `SET VARIABLE n = (SELECT count(*) FROM orders)` |
| `UPDATE o SET city = 'Rome' FROM orders o WHERE o.id = 1` | `UPDATE orders AS o SET city = 'Rome' WHERE o.id = 1`. The table named again in `FROM` is a second copy of it, and every row is updated |
| `UPDATE o ... FROM orders o JOIN customers c ON ...` | `UPDATE orders AS o SET city = c.city FROM customers c WHERE o.customer = c.id`, with only the other tables in `FROM` |
| `DELETE o FROM orders o JOIN customers c ON ...` | `DELETE FROM orders AS o USING customers c WHERE o.customer = c.id` |
| `INSERT orders ...`, `DELETE orders` | `INSERT INTO orders (id) VALUES (7)`, `DELETE FROM orders WHERE id = 7` |
| `OUTPUT inserted.id` | `INSERT INTO orders (id) VALUES (8) RETURNING id`, at the end; so with `UPDATE` and `DELETE` |
| `id int IDENTITY(1,1)` | `CREATE SEQUENCE ids; CREATE TABLE made (id INTEGER DEFAULT nextval('ids'), city VARCHAR)` |
| `nvarchar(max)`, `datetime2`, `money`, `uniqueidentifier` | `CREATE TABLE types (a VARCHAR, b TIMESTAMP, c DECIMAL(19, 4), d UUID)` |
| `ALTER COLUMN city varchar(50)` | `ALTER TABLE orders ALTER COLUMN city TYPE VARCHAR(50)` |
| `FROM orders WITH (NOLOCK)`, `SET NOCOUNT ON` | Leave them out. Reading never waits for a change that is under way |
| `BULK INSERT orders FROM 'orders.csv'` | `COPY orders FROM 'orders.csv'`, or `SELECT * FROM read_csv('orders.csv')` to look at it first |
| `sys.tables`, `sys.columns` | `SHOW ALL TABLES`, `SELECT * FROM information_schema.columns` |
| `IF`, `WHILE`, `PRINT`, `BEGIN TRY` | A script runs its statements one after the other, and stops at an error. `DROP TABLE IF EXISTS old` does without an `IF` |
| `SELECT * INTO copied FROM orders` | `CREATE TABLE copied AS SELECT * FROM orders` |
| `SELECT * INTO #recent FROM orders` | `CREATE TEMP TABLE recent AS SELECT * FROM orders`, which only its query window sees |
| `BEGIN TRAN`, `COMMIT TRAN` | `BEGIN`, `COMMIT`. After an error in a transaction only `ROLLBACK` runs, and its changes are lost |
| `CROSS APPLY (SELECT id + 1 AS n) x` | `SELECT * FROM orders o CROSS JOIN LATERAL (SELECT o.id + 1 AS n) x` |
| `CROSS APPLY STRING_SPLIT(city, ',') s` | `SELECT * FROM orders o CROSS JOIN LATERAL (SELECT unnest(string_split(o.city, ',')) AS value) s` |
| `STRING_AGG(city, ',') WITHIN GROUP (ORDER BY city)` | `string_agg(city, ',' ORDER BY city)` |
| `OUTER APPLY (SELECT id + 1 AS n) x` | `SELECT * FROM orders o LEFT JOIN LATERAL (SELECT o.id + 1 AS n) x ON true` |
| `NEWID()`, `GETUTCDATE()` | `uuid()`, `now() AT TIME ZONE 'UTC'` |
| `sp_help 'orders'` | `DESCRIBE orders`. There are no stored procedures, and no `EXEC` |
| After an error, the batches after the next line with `GO` still run | The script stops at the error, and Messages says what was not run |
| A line with `GO 5` runs its batch five times | `GO` takes no number: write it alone, which runs its batch once |
| An `UPDATE` of a row that another transaction has changed waits for it | It fails at once with a conflict. Commit or roll back the other transaction, and run it again |
| The schema `dbo` | The schema `main`, as in `SELECT * FROM main.orders` |

## Results

- Results grid that only renders the rows in view, and of a very wide result only the columns near
  it; nested values shown as JSON, with the numbers in them as numbers
- Select cells as in a spreadsheet: click, drag, Shift+click, the arrow keys, a column header, a row
  number, or the corner for everything. Drag along the headers or the row numbers for several
  columns or rows. Ctrl+C copies, Ctrl+Shift+C copies with the column names; both are on the
  right-click menu too. Right-clicking a column header selects that column, unless it is in the
  selection already. With nothing selected nothing is copied, and the status bar says so, as it does
  when another program keeps the clipboard to itself. A NUL
  character is copied as `␀`, since on Windows a paste would stop at it. Edit > Select All selects
  all of what has the keyboard: the cells of a grid, the script in the editor, the messages, the
  value in the value viewer
- Ctrl+click (Cmd+click on macOS) on a row number or a column header adds that whole row or column
  to the selection, or takes it away; the last one stays selected. Rows are copied one after the
  other and columns side by side, in the order of the grid. Shift+click, or dragging on, then goes
  on from the one clicked last and keeps the others. Everything, whole columns, and everything but
  the rows you took away include the rows that are still to arrive. A selection is of rows or of
  columns: Ctrl+click on a column header with rows selected starts a new one. Cells are selected as
  one block, so Ctrl+click on a cell selects only that cell
- With the keyboard, Shift+Space selects the whole row and Ctrl+Space the whole column of the active
  cell, or all those a block of cells reaches; one after the other they select everything. Shift with
  an arrow key then adds the next row or column. The keys are the same on macOS, where the system may
  keep Ctrl+Space for switching between keyboards. Rows or columns apart from each other are picked
  with the mouse only
- A column starts as wide as its name and first values need, and grows, up to 456 pixels (about 60
  characters), when longer values arrive or are scrolled into view. The name of a column of numbers
  is on the right, over the numbers. Rest the pointer on a value that is cut short to see it. Drag
  the edge of a column header to size the column, or double-click the edge to fit it to its name and
  all the values in the grid, up to 800 pixels; Fit Column on the header's right-click menu, and
  Alt+Enter for the column of the active cell, do the same. A column you have sized by hand keeps
  its width, also when you run the query again and it gives the same columns in the same place. One
  that was fitted keeps its width too, but grows, up to the same 800 pixels, when longer values
  arrive or are scrolled into view
- Ctrl+F in a grid, or Find in Results on its right-click menu, opens Find in Results beside the
  pane's tabs. With the keyboard on the Results tab Ctrl+F does so too, for the grid you used last.
  It searches the column names and the cells for what you type, as the grid shows them and whatever
  the case, and takes the active cell to the match: Enter or F3 goes to the next one, with Shift to
  the one before, and Escape closes it. After that F3 and Shift+F3 in the grid still go to the next
  match and the one before, and open it again; on macOS so do Cmd+G and Cmd+Shift+G. Each query
  window keeps what you looked for in it last. The count beside it is of the whole grid, with which
  match you are at until you go to another cell; for a result that was cut off it says so by naming
  how many rows were searched. All of a long value is searched, and not only what the grid shows of
  it. In the active cell the match is marked, and where it is further into the value than the cell is
  wide, the cell shows that part of it, between dots, until you go on
- Double-click a cell (or press Enter) to see its whole value: lists, structs, maps and JSON as a
  tree you can open and close, with the text in them in quotes, long text in full. The items of a
  list are numbered as SQL counts them, from 1, so the one marked 2 is `l[2]`; those of a JSON array
  count from 0, as in `j->0`; the entries of a map have their keys, so the one marked `"k1"` is
  `m['k1']`. Opened from Find in Results, it marks the first match and scrolls to it. Beside the
  type is how long a text is, in characters as `length()` counts them, and how many bytes a BLOB
  has; a text with nothing in it shows as `(empty text)`. Ctrl+A there selects the value and nothing
  else, and Ctrl+C copies the part of it you selected, or all of it as Copy does. Drag the lower
  right corner to size the viewer, or press the arrow keys on it; a double click gives it its usual
  size again. Wrap, below a text, breaks its long lines. Both are kept for the next launch, but a
  plan in `explain_value` is never wrapped until you say so
- When a script gives several results, the status bar has the row count of the one whose grid you used
  last beside that of all of them: `Result 2: 7 rows, 260 in all`. Where it is narrow it shows only
  the count of all, and its tooltip has both. Run the script again and the result in the same place
  is the one in use, with the keyboard in its grid if it was there before; each query window keeps
  its own
- Results are capped at 200,000 rows per result set for now; a line under the grid, the row count in
  the status bar (a + after the number, which is all the bar shows where it is narrowest) and the
  Messages tab say so when a result is cut off. So is a result that there is no memory for, and they
  then say that instead: the results in all query windows together can take some 2 GB, as several do
  that have 200,000 rows and a hundred columns or more, or long texts. Closing a query window, or
  running something else in it, makes room; selecting fewer columns needs less of it. The rest of a
  query is then stopped; a statement that changes data is run to its end, so that its change is made
  in full. Save Results As to CSV, tab-separated text or JSON saves what the grid holds, so a result
  that was cut off is saved cut off, and the status bar says so until your next action (its tooltip
  has the whole text where the bar has no room for it); the same goes for the rows of a query that
  was cancelled while they were arriving.
- To save all the rows of such a result, use Save Results As with a name that ends in `.parquet`.
  For a CSV file of all of them, run `COPY (your query) TO 'folder/file.csv'`, with the query
  without its semicolon. Give the whole path: a relative one starts from your home folder, and a
  file that is there already is written over without a question. Such a file does not start with the
  mark that tells Excel it is UTF-8, so Excel may show accented and other letters wrong when you
  double-click it: open it there with Data > From Text/CSV and choose UTF-8. An Excel sheet holds
  1,048,576 rows at most

## Saving results

- Save Results As (right-click a grid, or the File menu) writes the grid to CSV, tab-separated text
  or JSON, going by the file name you give: `.json` is one array of objects, `.jsonl` or `.ndjson`
  one object per line, `.tsv`, `.tab` or `.txt` tab-separated, and any other name CSV.
- Of several results the one whose grid you used last in the query window is saved, or the first. The
  title of the dialog says which, as in "Save Results As - result 2 of 3" (on macOS, a line in the
  dialog), and so does the status bar once it is saved
- The dialog suggests the name of the query window, as `monthly.csv` for `monthly.sql`, and the
  number of the result where there are several, as `monthly (result 2).csv`. For a window without a
  name of its own, such as `SQLQuery1.sql`, it is `results.csv`
- A CSV file, and one of tab-separated text, starts with the mark that tells Excel it is UTF-8,
  except where the name of its first column has to be in quotes, as `round(x, 2)` has in a CSV file,
  since DuckDB would then read the columns wrong. A name or value with a `#` in it is put in quotes,
  as DuckDB does, so that it is not read as a comment.
- In JSON, a FLOAT or DOUBLE that is infinite or not a number is written as `Infinity`, `-Infinity`
  or `NaN` without quotes, as DuckDB writes it, so DuckDB reads the column back as numbers; so is
  one inside a JSON value, however DuckDB had it spelled (`nan`, `inf`, `-NaN` and the like). Strict
  JSON has no way to write these, so some other programs refuse such a file (the grid and Copy keep
  them in quotes).
- A name ending in `.gz` or `.zst` is refused, since what is written is not compressed and could not
  be read back under that name. One ending in `.xlsx` or `.xls` is refused too, since no Excel
  workbooks are written: save as `.csv`, which Excel opens.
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
- Saving as Parquet runs the query again and saves all of it. Meanwhile the status bar shows the time
  and the progress of that, as for any query, and Cancel stops it.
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
  roll it back first. The status bar then says so, and the results stay. It stops at a `USE`, as
  what follows would be planned in the wrong database: run that first, then select what follows it
  and press Ctrl+L again. A statement that uses what an earlier one of the script would make, such as
  a temporary table, a macro or a new column, has no plan until that one has been run. That is no
  error: Messages says at which line it is made, and the rest of the script is planned. When a
  statement has no plan, the status bar says to look in Messages, which has why.
  With Include Actual Execution Plan on (Ctrl+M), each query you execute also shows
  its plan with the rows and time of every operator; the status bar says when you turn it on or off.
  The time of an operator is added up over all threads, so it can be more than the time above the
  plan, which is how long the query took. "Slowest" above such a plan goes to the operator that took
  the most time. A large plan zooms with the buttons beside that, or with Ctrl and the mouse wheel
  (Cmd or Ctrl on macOS), Fit shows all of it, and dragging its background moves it. What is known
  of the operator you choose is beside the plan, or under it where the pane is too narrow for both.
  Rest the mouse on an operator to see most of it in a tooltip, also where the plan is too small to be
  read. Of several plans each keeps its height whichever operator you choose, and the details scroll.
- The box of an operator says what it works on: the table, the CTE or the file it reads, the kind of
  a join with its first condition, or what it filters, groups, sorts or adds up, with `…` after it
  where there is more, but not a column that DuckDB has only a number for, which is in the details.
  An actual plan says `Index Scan` for a scan of a table that went by an index
  and `Seq Scan` for one that did not. DuckDB itself calls both `SEQ_SCAN`, and it chooses between
  them only as the query runs, so an estimated plan says `Seq Scan` for either. Nor does an estimated
  plan say which files are read.
- `EXPLAIN` and `EXPLAIN ANALYZE` work too. Messages has their plan as DuckDB prints it, and shows
  first where a script gives nothing else; the grid has it in one cell. The plans above say the same
  and more, without a word added to the script.
- For tuning a query, run after run: a run started while Execution Plan is showing shows its plan
  there when it is done, and until then the plan from before. One that gives no plan, or fails, goes
  to Results or Messages as usual. The next plans of a query window have the size you chose last.
  After Fit they are fitted too, though no smaller than half size, at which they can still be read.
  A plan of the same shape as the one before keeps the operator you chose, and of several plans the
  one you were looking at stays in view.
- The right-click menu of a plan, or Shift+F10 on an operator, has Copy Plan as Text: the query and
  all operators, indented, with their rows, times and details, to send to someone or keep with a
  ticket. Copy Operator Details, or Ctrl+C on an operator or in the panel beside the plan, copies
  what the panel says of that operator; text you have selected in the panel is copied as it is.
  Lists have commas between their entries there; a line break inside a quoted text stays one.
- Not every statement has an actual plan. DuckDB runs the simplest ones without one, such as a
  `SELECT count(*)` of a whole table, an `INSERT ... VALUES`, a `DESCRIBE` or a `SET`, and it writes
  none for a result that was cut off: for a plan of that query, add a `LIMIT`, or
  press Ctrl+L (Cmd+L on macOS) for the estimated one. Messages says which statements had no plan
  and why, and the status bar says so when none had. Each plan is headed with its statement's number
  in the script, or in what was selected of it, with those that have no plan counted too. In a script
  of several statements its line comes with that, as in "Query 7 (line 12)", there and in what
  Messages says of those without a plan: click the line, or press Enter on it, to go to the statement.
- DuckDB does not count the rows of every operator. For a `UNION` an actual plan shows the rows of
  its inputs together, and for a CTE those of the query that uses it. An operator that changes or
  writes data, such as `Update` or `Batch Insert`, gives DuckDB one row with its count in it: the plan
  shows the rows that it was given, where that is how many it changed, as Messages has it. Where the
  plan does not tell, as for the inputs of a `POSITIONAL JOIN`, for a `DELETE` that was given a row
  twice and for what a `MERGE INTO` without a `RETURNING` does, it shows no rows. A 0 means that no
  row came.
- To plan a script, DuckDB still opens the files and contacts the addresses the script names, so an
  estimated plan is not a safe way to look at a script from someone else. A statement with a `PIVOT`
  that does not list its values with `IN` gets no estimated plan, because DuckDB has to run a query
  for those values before it can plan it, and neither does an `ALTER TABLE` that adds a column with a
  `DEFAULT` that is worked out, such as `uuid()`, which DuckDB runs as several statements: Messages
  says so, and the rest of the script is planned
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
- Two windows with the same name have the folder of their file after it, as in `report.sql (north)`,
  also when closing one asks about it. Where no folder tells them apart, a preview of data files, or a
  query that was renamed or brought back with Reopen Closed Query, gets a number instead, as in
  `monthly (2).sql`. A window
  without a file can be given a name: double-click its tab, press F2 on it, or choose Rename from its
  right-click menu. It keeps that name for the next launch, and Save suggests it, also while it is
  still being typed
- Right-click a tab, or press Shift+F10 on it, for Save, Rename, Close, Close Others and Close All,
  and for a window on a file Copy Full Path and Open Containing Folder. Close Others and Close All ask
  about each window that has something to lose, and Cancel leaves that one and the rest open. The
  window that a question is about is in front while it is asked. Drag a
  tab to move it, or press Alt+Left and Alt+Right on it; the tabs are in that order at the next launch
- File > Save All saves every window on a file that has unsaved changes, and says how many it saved. It
  asks where Save would, and where you choose Cancel it goes on with the next. It has no key, as
  Ctrl+Shift+S is Save As
- A file that another program changed is not saved over without asking: Overwrite keeps the text in
  the window, and Reload from Disk takes what the file holds now. Undo brings the replaced text
  back. When you come back to Query Workshop or open the file again, a window with no changes of its
  own shows the file as it is now, and the status bar says so; when you start the app, it just shows
  it. One with unsaved changes keeps them, and so does one with text selected that the new text
  would change. Where Reload from Disk changes the text that was selected, the selection is let go,
  and the next F5 runs nothing but says so: F5 again runs the whole script
- When the file of a query window is deleted, moved or renamed, as going to another branch in git
  may do, the window has the only copy of the text. It then counts as having unsaved changes: its
  tab has the `*`, the status bar says so once when you come back or start the app, closing it asks,
  and Save writes the file again. Once the file is back as it was, the `*` goes. The same holds for
  a file that another program has emptied, but saving then asks which text to keep. Some programs
  empty a file only to write it again: once it has text, the `*` goes, and a window with no changes
  of its own shows the new text. A file that is only out of reach, as when its drive or its whole
  folder is not there, leaves the window as it is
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
- File > Open Recent lists the last ten scripts and database files you opened or saved, and the last
  five data files you opened or dropped on the window. A data file chosen there is shown in a new
  query window, as Open shows it; a database that was open read-only is opened read-only again
- Query text is saved as you type and restored on the next launch, whether or not it is in a file,
  with the cursor and the view where you left them. Where Query Workshop was ended without warning,
  as by a power cut, all but the last few seconds of it is there. A query that was never saved to a
  file closes without asking about its text. A save is a step for Undo: after typing on, one Ctrl+Z
  goes back to what was saved
- File > Reopen Closed Query (Ctrl+Shift+T) brings back the one closed last, and then those before
  it, up to 20 of them, and all that were closed together with Close Others or Close All: one that
  was never saved with the text it had, and a script from its file, or with the text it had if the
  file is gone or has been emptied, each in the database it was in, at its place among the tabs and
  with the cursor where it was. Those that were never saved can be brought back at the next launch
  too, as far as there is room for their text (about a million characters in all, or less where the
  open windows need it). Closing a query window that is running a query or saving results, or that
  has an open transaction, asks first, since the query would be cancelled and the transaction rolled
  back
- When you close one query window with an open transaction, Commit and Close commits it first. Only
  the `COMMIT` is run, not what is in the window, and only once you have answered whether to save the
  window's text too. If the commit fails, the window stays open, and the status bar and Messages say
  why; DuckDB has then rolled the transaction back, as where another window has added the same key.
  Where the transaction has failed already there is nothing to commit, and the question says that its
  changes are lost either way. Close Others and Close All only ask whether to close, which rolls it
  back
- Drag `.sql` files onto the window to open them; drag CSV, TSV, JSON, Parquet or Excel (`.xlsx`)
  files onto the window to get a new query window with a
  `SELECT * FROM system.main.read_csv('...') LIMIT 1000` query for each, already run (the full name
  means a database you have open cannot put a `read_csv` of its own in place of DuckDB's); drop a
  DuckDB database file to open it. The query shows the first 1,000 rows at most, as the comment
  above it says: take out `LIMIT 1000` to read all of the file. Under it is a `CREATE TABLE ...
  AS` for all of its rows, as a comment: select it from `CREATE` to the end of the line and press
  F5 to keep the file as a table. For a JSON file it has `sample_size = -1`, with which DuckDB
  looks at all rows for the types of the columns, and not only at the first. With only comments
  selected, F5 says that nothing was run. The window is named after the file but is not on it:
  Save asks for the name of a `.sql` file. `.txt` and `.tab` files are read as CSV, and DuckDB
  finds out what separates their columns. Line-delimited JSON (`.jsonl`, `.ndjson`) and `.parq`
  count too, and so do CSV, TSV and JSON files compressed with gzip or zstd (`.csv.gz`,
  `.json.zst`), and workbooks with macros (`.xlsm`), whose macros are not read. For a file in a
  folder with a name such as `year=2024` they have `hive_partitioning = false`: DuckDB would
  otherwise make a column `year` of the folder, also in place of one that the file has. Take it
  out to have that column. Of a CSV or JSON file with nothing in it, the status bar says that it
  is empty
- Where the rows of a CSV file do not all have the same number of values, DuckDB may read all of it
  as one column, leave out the rows before the first long one, as if they were a title, or not read
  it at all. Nor does it read one that Excel or another Windows program has not written in UTF-8
  until it is given the encoding. The status bar then says so, and a click there has the preview as
  it should be: with `null_padding = true`, which fills the short rows with NULL, or `encoding =
  'latin-1'`, or whatever else the file needs, in its query and in its `CREATE TABLE`. Open in New
  Query puts it in a query window, where you can read it before you run it. Where the file has
  characters that latin-1 has not, such as € or curly quotes, the encoding is `windows-1252`, for
  which DuckDB downloads an extension the first time. A file in UTF-16, which Windows calls Unicode
  text, has `encoding = 'utf-16'`, also where it is compressed. A title above the names of the
  columns is left out with `skip` where short rows are filled, and a file with a line break in a
  name that is not one of Windows, as Excel writes it, has `new_line = '\r\n'`. Where DuckDB splits
  the rows at the commas of decimals, as in `1;0,50`, since they do not all have as many semicolons,
  it has `delim = ';'`. Query Workshop tries the file to find this out, for five seconds at most. In
  a file of up to 256 MB, or 32 MB where it is compressed, it also counts the lines: where all
  options together would lose some of them, it goes back to fewer options, so that a title may then
  stand for the names. Files larger than memory are opened and checked too. In the window
  that lacks rows, or has them as one column, a comment says so too, and its `CREATE TABLE` is
  changed to keep all of them, unless you have edited the text by then. In queries of your own, the
  error has a hint with the option
- Once a CSV file is shown, Query Workshop goes through all of it, for five seconds at most, and
  changes the `CREATE TABLE` where the rows need it: with `sample_size = -1` where a column of
  numbers has a text far down, and then `header`, so that the first row is still taken for what it
  is in the preview. So it does where DuckDB would change values without an error, as it rounds
  decimals that first come after 20,480 rows of whole numbers, cuts the time off what comes after
  dates, and leaves out the zeros of `00123`; a comment then names the columns. This is looked for
  in small files too. Where no other type keeps the values, as for times with and without a zone in
  one column, the column is read as text, with `types`. Times with seven to nine decimals, as those
  of `datetime2` in SQL Server, are read as `TIMESTAMP_NS`, which has room for them. In a larger
  file than those above, the other columns with such values are read as text. It has `null_padding =
  true` where a row has more or fewer values than those before it, with the number of that line in a
  comment. A comment also says what DuckDB left out: a title above the rows, and lines that begin
  with `#`, which it takes for comments. Where that is more than comments, as in `item #5`, the
  status bar says so too and has the query with `comment = ''`. Where all columns are of text,
  DuckDB cannot tell names from a first row and takes it for the names: the comment says to add
  `header = false` if it is a row
- Of an Excel workbook the first sheet is read. For another, give its name in both statements, as in
  `read_xlsx('sales.xlsx', sheet = 'March', stop_at_empty = false)`; `range = 'A3:F100'` reads a
  part of a sheet, as where a title is above the table. `stop_at_empty = false` is there because
  DuckDB would otherwise end at the first empty row; an empty row is one of NULLs. A column gets its
  type from the first row, so where a cell further down does not fit, as `n/a` among numbers, the
  status bar has a query that reads every column as text. So it has where a column that begins with
  a number has texts that are no longer the same as numbers, such as the code `00456`. DuckDB then
  gives dates as numbers, the days since 1899-12-30, and so it does where the first row has no date
  in their column: the query turns them into dates again, with `REPLACE`, where all numbers of the
  column are dates, and else a comment says so. A workbook that counts its days from 1904, as those
  of Excel for Mac once did, has its dates put right in the same way. Dates before 1 March 1900 are
  a day earlier than in Excel, which has a 29 February 1900, and a comment says so. Where the first
  row has only a time of day, a comment says that the dates further down are left out. DuckDB also
  reads no more columns than the first row has. Where there are cells beside those, as under a title
  or in a column without a heading, the status bar says that they were left out and has a query with
  the `range` of all of them, and so has the `CREATE TABLE`. DuckDB downloads its extension for
  workbooks the first time, and where it cannot, the status bar says so. Old Excel workbooks
  (`.xls`) cannot be read: save them as `.xlsx` or `.csv`
- For a file of another kind, click what the status bar says for a query to try
- `.sql`, data and database files given on the command line, or through "Open with", are opened,
  also when Query Workshop is already running; the rows of a data file are shown as when you drop it
  on the window, and of a file of a kind that is not opened, or that is not there, the status bar
  says so. A database opened this way, or with a double-click, is opened read-write, even if it was
  open read-only last time. If it is open read-only already, as it is when it was still open
  read-only when Query Workshop last closed, it is reopened read-write, and the status bar says so.
  This does not happen if you opened it read-only, or made it so, since Query Workshop started, other
  than with an ATTACH in a script. The installers register Query Workshop for `.duckdb` and `.ddb` databases: on Windows
  the installer makes it the default app for them, and on macOS and Linux it is offered under "Open
  with" for them and for `.sql` scripts too. On Windows it is not registered for `.sql`, so that it
  does not take over the app those scripts open in. It is not registered for `.db`, which many other
  programs use, nor for data files, but you can choose it for those yourself. On Linux, `.duckdb`
  files are offered to it only where the tool that integrates the AppImage installs the file type it
  carries

## The window and the keyboard

- Ctrl+Tab and Ctrl+Shift+Tab move between query tabs. F6 and Shift+F6 go from the editor to the
  results, to Object Explorer and round again; of several results, to the one used last. Ctrl+U goes
  to the database dropdown, as in SSMS, where the arrow keys choose another database, and F6 goes
  back to the editor. In the editor Tab indents, so to leave the editor with the keyboard press Ctrl+Shift+M: Tab and Shift+Tab then move to the rest of the window, and
  the status bar says so, until Ctrl+Shift+M is pressed again. Ctrl+Shift+M, and the keys of Find,
  Replace, Go to Line, Toggle Line Comment, Make Uppercase and Make Lowercase, work from wherever
  the keyboard is, and take it to the editor; but Ctrl+F in Object Explorer goes to its filter, and
  in a grid or on the Results tab to Find in Results, and F5 in Object Explorer refreshes it. On the
  query tabs themselves the arrow keys, Home and End move to another tab, Alt+Left and Alt+Right
  move the tab itself, F2 renames a query without a file, and Delete closes the one that has the
  keyboard. A click on a tab is for its query, and takes the keyboard to the editor. The splitters
  beside Object Explorer and above the results take the keyboard too: the arrow keys move them, and
  Home and End make the pane as small or as large as it goes. With the mouse, take hold of one on its
  line or a few pixels beside it. The sizes you give the two panes are kept for the next launch;
  until you size the results, they take a little less than half of the height, whatever the size of
  the window. In a grid, Alt+Right and Alt+Left widen and narrow the column of the active cell, and
  Alt+Enter fits it to its values. Shift+F10 or the Menu key opens the right-click menu of the row
  the keyboard is on in Object Explorer, of the active cell in a grid, of the messages, or of the
  query tab the keyboard is on, on macOS too. In such a menu a letter goes to the next item
  that begins with it. When that row goes, as after Detach, the keyboard moves to the row next to it,
  or the one it was under.
- On macOS the shortcuts above are pressed with Cmd where they say Ctrl (Cmd+O, Cmd+L, Cmd+K Cmd+D
  and so on), and with Option where they say Alt, with these exceptions: Ctrl+Tab and Ctrl+Shift+Tab
  stay as they are, and so do Ctrl+Shift+M and Ctrl+Space (or Cmd+I in a script); Include Actual
  Execution Plan is Cmd+Shift+M, because Cmd+M minimizes the window; Close Query is Cmd+W; Word Wrap
  and Change Database have no key; on the query tabs the key labelled delete closes the one that has the keyboard, as
  Delete does; and since a Mac keyboard has no Break key, a query is cancelled from the toolbar or
  the Query menu.
- In a narrow window, as at a large zoom, the buttons of the toolbar are icons alone: first New Query
  and Format, then the two plan buttons, and Execute last. Each still has its name in its tooltip.
  The plan button with the small triangle is Include Actual Execution Plan, which has a blue edge
  while it is on
- A screen reader reads the script, with the name of its query, as the keyboard comes to the editor,
  and says the name of each query you go to with Ctrl+Tab. The editor gets this ready when Windows or
  macOS tells of a screen reader, also one that is started later
- The window opens where it was when you closed it, as large as it was, and maximized if it was. Where
  the screen it was on is not there any more, it opens on the main one, no larger than fits
- The title of the window, which the taskbar and Alt+Tab show, is the query tab in front and its
  database, as in `report.sql* - sales - Query Workshop`, with the `*` of unsaved changes
- The status bar says where the cursor is in the script, as `Ln 4, Col 12`, and how many characters
  are selected. Click it to go to another line. Where the bar is narrow this is the first to go
- What went wrong is said in the status bar, with the reason first. Click it to read all of it, and
  to copy it. With the keyboard, F6 to the results and then Tab goes there, and Enter opens it;
  Ctrl+Shift+M leaves it there too
- Dark mode: the button at the right-hand end of the toolbar, or View > Dark Mode, switches the
  whole window to dark and back: the editor, grids, plans, the right-click menus and the value
  viewer. Open, Save and the other dialogs the system draws go with it on macOS; on Windows and
  Linux they keep the system's own colours. It starts light, whatever the system uses, and keeps
  your choice for the next launch

## Closing

- Closing Query Workshop asks first if a query is running, results are being saved, a database file
  is being opened or closed, a query window has an open transaction, the `memory` database or
  another one in memory, as from `ATTACH ':memory:' AS scratch`, has tables, or there are changes
  too large to keep for the next launch, and also when the window is too busy to say; otherwise it
  closes without a word. The question names the query windows it is about
- Tables in `memory` are not asked about once all of it is saved with Save to Database File, until
  something there may have changed again, and so it is with each other database in memory. "Don't
  ask again about tables in memory" has closing leave them out from then on. To be asked again,
  delete `memory-question.json` from the folder Query Workshop keeps its settings in:
  `%APPDATA%\Query Workshop` on Windows, `~/Library/Application Support/Query Workshop` on macOS and
  `~/.config/Query Workshop` on Linux
- On the way out every database is closed properly, so what you committed is in the database file
  itself and not left in a `.wal` file beside it. Writing a large database out of its `.wal` file
  can take a while; the window is hidden meanwhile, and Query Workshop waits for as long as the work
  goes on, up to ten minutes, as it does for a `COMMIT` that is under way. A query that does not
  stop when it is cancelled is waited for a few seconds only. A script that is still being saved is
  finished first, for up to half a minute, and no other save is started once you have chosen to
  quit, so the file is not left with only part of its new text. A database that is still being
  opened when you quit is finished first, and the databases that were already open are written out
  before that.
- When Windows shuts down or signs you out, Query Workshop holds it back while it does this; if
  Windows ends it anyway, a `.wal` file can be left, and DuckDB takes it in the next time the
  database is opened.
- A results file that was still being saved is thrown away; on a drive that has stopped answering
  that is waited for half a minute at most. What could not be removed, or was left when the app was
  ended, is removed the next time Query Workshop starts or, if its drive is away then, at a later
  start within 90 days. On Windows, complete results that were just being copied over an existing
  file are kept: that file may have only part of them, and all of them are next to it, as `sales
  (complete).csv`
