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

To install a newer version, close Query Workshop and run the new installer. On Windows the installer
and the uninstaller ask you to close it if it is open, so that it can ask about work that is not
saved yet; run with `/S`, where nothing is asked, they stop instead and change nothing.

On Linux, where the system does not let apps start a sandbox of their own, as Ubuntu 24.04 and later
do not by default, the AppImage runs without Chromium's sandbox.

### Uninstalling

Uninstall Query Workshop under Settings > Apps on Windows, move it to the Trash on macOS, or delete
the AppImage on Linux. The text of your queries, your settings and the log are kept, for when you
install it again. To remove those too, delete these folders:

| Platform | Folder |
|---|---|
| Windows | `%APPDATA%\Query Workshop` |
| macOS | `~/Library/Application Support/Query Workshop`, and `~/Library/Logs/Query Workshop` for the log |
| Linux | `~/.config/Query Workshop` |

Scripts and databases you saved are where you saved them, and are not touched.

## First steps

1. Start Query Workshop. There is nothing to connect to: a query window is open, on an in-memory
   database named `memory`.
2. Drop a CSV, Parquet, JSON or Excel (`.xlsx`) file on the window to see its rows, or open a
   database with File > Open Database. Its tables are then listed in Object Explorer. To keep a file
   you dropped as a table, select from `CREATE` to the end of the line under its query and press F5.
3. Write a query and press F5. With something selected, only that is run.
4. Double-click a cell to see all of its value, or right-click the grid to copy it or save it to a file.
5. What you make in `memory` is gone when you close the app, which asks first if there are tables in
   it. To keep it, right-click `memory` in Object Explorer and choose Save to Database File.

## What it does

- **Object Explorer** with databases, tables, views, columns, keys, indexes, triggers, types and macros, a filter, and scripts on the right-click menu
- **Query windows** in tabs, each with its own connection and database, `USE` and `GO` as in SSMS
- **Completion** that knows your tables, columns, macros and DuckDB's functions, help with a function's arguments, and a SQL formatter
- **Errors** that give the line of the script, and go there when clicked
- **Results** as a grid you select and copy from as in a spreadsheet, with a viewer for nested values
- **Save results** as CSV, tab-separated text, JSON or Parquet
- **Execution plans**, estimated and actual, drawn as SSMS draws them, with the slowest step pointed out
- **Several databases** open side by side, read-only or read-write, and opened again at the next launch
- **Nothing lost by accident**: query text is kept as you type, and closing asks when it would lose work
- **Dark mode**

The [guide](docs/guide.md) has all of it in detail.

## Keyboard shortcuts

| Does | Windows and Linux | macOS |
|---|---|---|
| Execute the selection, or the whole script | `F5` or `Ctrl+E` | `F5` or `Cmd+E` |
| Execute the selection, or the statement the cursor is in | `Ctrl+Enter` | `Cmd+Enter` |
| Cancel the executing query | `Alt+Break` | the toolbar or the Query menu |
| Display the estimated execution plan | `Ctrl+L` | `Cmd+L` |
| Include the actual execution plan | `Ctrl+M` | `Cmd+Shift+M` |
| Show suggestions | `Ctrl+Space` | `Ctrl+Space` or `Cmd+I` |
| Take the highlighted suggestion | `Tab` | `Tab` |
| Show a function's parameters | `Ctrl+Shift+Space` | `Cmd+Shift+Space` |
| Format SQL | `Shift+Alt+F` or `Ctrl+K Ctrl+D` | `Shift+Option+F` or `Cmd+K Cmd+D` |
| Toggle comment | `Ctrl+/` | `Cmd+/` |
| Find | `Ctrl+F` | `Cmd+F` |
| Replace | `Ctrl+H` | `Cmd+Option+F` |
| Go to line | `Ctrl+G` | `Ctrl+G` |
| Wrap long lines, or not | `Alt+Z` | the View menu |
| New query | `Ctrl+N` | `Cmd+N` |
| Open a script, data file or database | `Ctrl+O` | `Cmd+O` |
| Save | `Ctrl+S` | `Cmd+S` |
| Close the query | `Ctrl+F4` or `Ctrl+W` | `Cmd+W` |
| Reopen the query closed last | `Ctrl+Shift+T` | `Cmd+Shift+T` |
| Next query | `Ctrl+Tab` | `Ctrl+Tab` |
| Show or hide the results pane | `Ctrl+R` | `Cmd+R` |
| Copy with headers | `Ctrl+Shift+C` | `Cmd+Shift+C` |
| Find in the results, when the keyboard is in a grid or on the Results tab | `Ctrl+F` | `Cmd+F` |
| Next pane | `F6` | `F6` |
| Go to the database dropdown | `Ctrl+U` | the Query menu |
| Let Tab leave the editor, or indent again | `Ctrl+Shift+M` | `Ctrl+Shift+M` |
| Filter Object Explorer, when the keyboard is in it | `Ctrl+F` | `Cmd+F` |
| Refresh Object Explorer, when the keyboard is in it | `F5` | `F5` |

Help > Keyboard Shortcuts lists all of them.

## Reporting problems

Please report anything that goes wrong, or that is not what you expected, under
[Issues](https://github.com/lab1702/queryworkshop/issues); Help > Report a Problem in the app
goes there too. Say which version you have (it is at the bottom of the Help menu), which
operating system, and what you did, with the SQL if you can share it. The menu item fills in the
version and the operating system for you. Issues are public, so
leave out anything private, such as passwords or real data.

If it stopped working or crashed, please attach the log too: Help > Open Log Folder shows where it is.
It says when the app and its database engine started and ended, and what kind of error they had, in two
files of half a megabyte at most. It leaves out your SQL, your data, and the names of your files and
databases, and has `~` for your home folder.

## Known limits

- Query Workshop does not update itself or say when there is a new version. Help > Downloads and
  Release Notes opens the page to look on
- There are no installers for Intel Macs, or for Windows and Linux on ARM
- The grid holds at most 200,000 rows of a result, or fewer where the results in all query windows
  together take some 2 GB. Save Results As Parquet saves all of them, and
  `COPY (your query) TO 'folder/file.csv'` writes all of them as CSV
- Object Explorer does not list temporary tables, views and macros
- Format SQL upper-cases unquoted names that are also keywords, such as `first` or `key`

## Development

Requires Node.js 22.12 or later (22, 24, or 26 and up; the odd-numbered 23 and
25 are not supported by the test runner).

Every push to main and every pull request runs the linter, the type check and unit tests
and the end-to-end suite on Windows, macOS and Linux.

```sh
npm install
npm run dev        # run the app with hot reload
npm test           # unit tests: the engine and everything else that runs without a window
npm run test:e2e   # builds, launches the app, and drives it
npm run typecheck
npm run lint
npm run screenshot # builds, and takes docs/screenshot.png again
```

Tests are named by what they test, and try what the app does rather than how its source reads.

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
drive it through the Node.js inspector (`--inspect`) and Chromium's debugging port
(`--remote-debugging-port`). `npm run icon` redraws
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
