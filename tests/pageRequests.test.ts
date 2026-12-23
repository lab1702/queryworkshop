// What the page asks the main process for: the dialogs, the script files, and the files results are saved to.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { abandonExports, exportsOpenCount, removeEngineParts } from '../src/main/exportFiles'
import { answerExportRequests } from '../src/main/exportRequests'
import type { ExportRequests } from '../src/main/exportRequests'
import { answerFileRequests } from '../src/main/fileRequests'
import type { Dialogs } from '../src/main/fileRequests'
import { fromPage } from '../src/main/fromPage'
import { fileKind } from '../src/shared/files'
import type { TextFile } from '../src/shared/protocol'
import { FakeDialogs, FakeIpc, FakeWindow } from './mainFakes'

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-requests-')))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A folder of its own for each test, and the same one as reached through a link. */
let folders = 0
let real: string
let link: string
let window: FakeWindow | null
let ipc: FakeIpc
let dialogs: FakeDialogs
let exporting: ExportRequests
const engine = {}

const ask = (channel: string, ...args: unknown[]): Promise<unknown> => ipc.invoke(channel, window!.webContents, ...args)

beforeEach(() => {
  real = join(dir, String(++folders))
  link = `${real}-link`
  mkdirSync(real)
  // A junction needs no special rights on Windows; elsewhere it is a link to a folder.
  symlinkSync(real, link, 'junction')
  window = new FakeWindow()
  ipc = new FakeIpc()
  dialogs = new FakeDialogs()
  const page = fromPage(ipc.asIpc, () => window?.asWindow ?? null)
  answerFileRequests(page, dialogs as unknown as Dialogs)
  exporting = answerExportRequests(page, dialogs as unknown as Dialogs, () => window, () => engine)
})
afterEach(() => abandonExports())

describe('the main process', () => {
  it('answers nobody but the page of its window', async () => {
    const path = join(real, 'a.sql')
    writeFileSync(path, 'select 1;')
    dialogs.picked = [path]
    const other = new FakeWindow().webContents
    const refused = (channel: string, ...args: unknown[]): Promise<unknown> => ipc.invoke(channel, other, ...args)
    expect(await refused('dialog:open')).toEqual([])
    for (const channel of ['dialog:database', 'dialog:memoryFile', 'dialog:saveScript', 'file:stamp', 'export:start']) expect(await refused(channel, path)).toBeNull()
    expect(await refused('dialog:confirmSave', 'a.sql')).toBe('cancel')
    expect(await refused('dialog:confirmOverwrite', 'a.sql')).toBe('cancel')
    expect(await refused('dialog:confirmClose', 'a.sql', [])).toBe('cancel')
    expect(await refused('dialog:confirmDetach', 'scratch', 1)).toBe(false)
    expect(await refused('dialog:confirmRestartEngine', [])).toBe(false)
    await expect(refused('file:read', path)).rejects.toThrow('Not allowed.')
    await expect(refused('file:write', path, 'x', 'utf8')).rejects.toThrow('Not allowed.')
    expect(readFileSync(path, 'utf8')).toBe('select 1;')
    expect(dialogs.boxes).toEqual([])
    expect([...dialogs.opened, ...dialogs.saved]).toEqual([])
  })
})

describe('the Open dialog', () => {
  it('shows by default every kind of file Query Workshop opens', async () => {
    await ask('dialog:open')
    const [{ filters, properties }] = dialogs.opened
    expect(properties).toEqual(['openFile', 'multiSelections'])
    const [shown] = filters!
    const names = ['a.sql', 'a.csv', 'a.tsv', 'a.csv.gz', 'a.tsv.zst', 'a.parquet', 'a.parq', 'a.json', 'a.jsonl', 'a.ndjson.gz', 'a.duckdb', 'a.db', 'a.ddb']
    for (const name of names) {
      expect(fileKind(name), name).not.toBeNull()
      // A dialog filter matches the last extension only, which for a compressed file is gz or zst.
      expect(shown.extensions, name).toContain(name.slice(name.lastIndexOf('.') + 1))
    }
    // And nothing it does not: each is the name of a file it opens, or of one within a compressed one.
    for (const extension of shown.extensions) {
      expect(fileKind(`a.${extension}`) ?? fileKind(`a.csv.${extension}`), extension).not.toBeNull()
    }
  })

  it('gives each file by its real path, so that a script already open is known for it', async () => {
    writeFileSync(join(real, 'a.sql'), '')
    dialogs.picked = [join(link, 'a.sql'), join(real, 'a.sql')]
    expect(await ask('dialog:open')).toEqual([join(real, 'a.sql'), join(real, 'a.sql')])
  })
})

it('a file is missing also where its folder is, which is not to say that it is gone', async () => {
  writeFileSync(join(real, 'a.sql'), '')
  const paths = [join(real, 'a.sql'), join(real, 'b.sql'), join(real, 'none', 'c.sql')]
  expect(await Promise.all(paths.map((path) => ask('file:missing', path)))).toEqual([false, true, true])
  expect(await Promise.all(paths.map((path) => ask('file:gone', path)))).toEqual([false, true, false])
})

describe('the Save As dialog', () => {
  it('gives the real path, also of a file that is not there yet, and nothing on Cancel', async () => {
    dialogs.picked = [join(link, 'new.sql')]
    expect(await ask('dialog:saveScript', 'sub/new.sql')).toBe(join(real, 'new.sql'))
    expect(dialogs.saved[0].defaultPath).toBe('new.sql')
    dialogs.picked = []
    expect(await ask('dialog:saveScript', 'new.sql')).toBeNull()
  })
})

describe('the New Database dialog', () => {
  it('does not give a file that is there: a database is never replaced', async () => {
    const path = join(real, 'shop.duckdb')
    dialogs.picked = [path]
    expect(await ask('dialog:database', 'create')).toBe(path)
    writeFileSync(path, 'x')
    expect(await ask('dialog:database', 'create')).toBeNull()
    expect(dialogs.boxes.map((box) => box.message)).toEqual(['shop.duckdb already exists.'])
    // Open Database takes it.
    expect(await ask('dialog:database', 'open')).toBe(path)
  })
})

describe('the Open Database dialog', () => {
  it('shows databases first, and on request the data files that are shown from there as well, workbooks too', async () => {
    await ask('dialog:database', 'open')
    const [{ filters }] = dialogs.opened
    expect(filters!.map(({ name }) => name)).toEqual(['DuckDB Database', 'Data Files', 'All Files'])
    expect(filters![1].extensions).toEqual(expect.arrayContaining(['csv', 'txt', 'parquet', 'json', 'xlsx', 'gz']))
    for (const other of ['sql', 'duckdb', 'db']) expect(filters![1].extensions).not.toContain(other)
    // A new one cannot be a data file.
    await ask('dialog:database', 'create')
    expect(dialogs.saved[0].filters!.map(({ name }) => name)).toEqual(['DuckDB Database', 'All Files'])
  })

  it('gives the real path of a data file, which is opened as Open opens it', async () => {
    writeFileSync(join(real, 'people.csv'), 'a')
    dialogs.picked = [join(link, 'people.csv')]
    expect(await ask('dialog:database', 'open')).toBe(join(real, 'people.csv'))
  })
})

describe('the dialog of Save to Database File', () => {
  it('is called after the database, and says of a file that is there how to go on', async () => {
    const path = join(real, 'my shop.duckdb')
    dialogs.picked = [path]
    expect(await ask('dialog:memoryFile', 'memory')).toBe(path)
    expect(dialogs.saved[0]).toMatchObject({ title: 'Save memory to Database File', buttonLabel: 'Save', defaultPath: 'memory.duckdb' })
    writeFileSync(path, 'x')
    expect(await ask('dialog:memoryFile', 'memory')).toBeNull()
    const [{ message, detail }] = dialogs.boxes
    expect(message).toBe('my shop.duckdb already exists.')
    expect(detail).toContain('Save to Database File always makes a new file')
    expect(detail).toContain('CREATE TABLE "my shop".t AS FROM "memory".t')
    expect(readFileSync(path, 'utf8')).toBe('x')
    // A name that is a reserved word, and one that DuckDB gives the file only with a number after it.
    dialogs.picked = [join(real, 'order.duckdb')]
    writeFileSync(dialogs.picked[0], 'x')
    expect(await ask('dialog:memoryFile', 'memory')).toBeNull()
    expect(dialogs.boxes[1].detail).toContain('CREATE TABLE "order".t AS FROM "memory".t')
    expect(dialogs.boxes[1].detail).toContain('If Object Explorer shows the file under another name than that of the file, use the one it shows.')
    // The one it is saved to a second time, which is not open as memory: that is the database it is copied from.
    dialogs.picked = [join(real, 'memory.duckdb')]
    writeFileSync(dialogs.picked[0], 'x')
    expect(await ask('dialog:memoryFile', 'memory')).toBeNull()
    expect(dialogs.boxes[2].detail).toContain('CREATE TABLE "memory_2".t AS FROM "memory".t')
    dialogs.picked = []
    expect(await ask('dialog:memoryFile', 'a/b')).toBeNull()
    expect(dialogs.saved.at(-1)!.defaultPath).toBe('a_b.duckdb')
  })
})

describe('the question before a query window with changes closes', () => {
  it.each([[0, 'save'], [1, 'discard'], [2, 'cancel']])('answers button %i with %s', async (button, answer) => {
    dialogs.response = button
    expect(await ask('dialog:confirmSave', 'a.sql', false)).toBe(answer)
    expect(dialogs.boxes[0].buttons).toEqual(['Save', "Don't Save", 'Cancel'])
    expect(dialogs.boxes[0].detail).toBe('Your changes will be lost if you do not save them.')
  })

  it('says that the file may hold only part of the text when an earlier save left it so', async () => {
    await ask('dialog:confirmSave', 'a.sql', true)
    expect(dialogs.boxes[0].detail).toMatch(/may now hold only part of the text/)
  })
})

describe('the question before a query window whose file is gone or emptied closes', () => {
  it('says why it is asked, as the user may have changed nothing', async () => {
    dialogs.response = 2
    expect(await ask('dialog:confirmSave', 'a.sql', false, 'gone')).toBe('cancel')
    expect(dialogs.boxes[0].detail).toMatch(/^The file was deleted, moved or renamed outside Query Workshop\. Save writes it again\./)
    await ask('dialog:confirmSave', 'a.sql', false, 'emptied')
    expect(dialogs.boxes[1].detail).toMatch(/^The file was emptied outside Query Workshop\. If you do not save, the text in this query window is lost\.$/)
  })
})

describe('the question before a query window with something under way closes', () => {
  it('says what would be lost, and stays open unless Close is chosen', async () => {
    dialogs.response = 1
    expect(await ask('dialog:confirmClose', 'a.sql', ['It will be cancelled.', 5, 'Another.'])).toBe('cancel')
    expect(dialogs.boxes[0]).toMatchObject({ message: 'Close a.sql?', detail: 'It will be cancelled.\nAnother.', buttons: ['Close', 'Cancel'], defaultId: 1, cancelId: 1 })
    dialogs.response = 0
    expect(await ask('dialog:confirmClose', 'a.sql', [])).toBe('close')
  })

  it.each([[0, 'commit'], [1, 'close'], [2, 'cancel']])('answers button %i with %s where a transaction can be committed', async (button, answer) => {
    dialogs.response = button
    expect(await ask('dialog:confirmClose', 'a.sql', ['It is open.'], true)).toBe(answer)
    expect(dialogs.boxes[0]).toMatchObject({ buttons: ['Commit and Close', 'Roll Back and Close', 'Cancel'], defaultId: 2, cancelId: 2 })
  })
})

describe('the question before a database in memory is detached', () => {
  it.each([[0, true], [1, false]])('answers button %i with %s', async (button, answer) => {
    dialogs.response = button
    expect(await ask('dialog:confirmDetach', 'scratch', 1)).toBe(answer)
  })

  it('says how many tables are lost, and keeps them on Enter and Escape', async () => {
    await ask('dialog:confirmDetach', 'scratch', 1)
    await ask('dialog:confirmDetach', 'scratch', 1200)
    expect(dialogs.boxes[0]).toMatchObject({ message: 'Detach scratch?', buttons: ['Detach', 'Cancel'], defaultId: 1, cancelId: 1 })
    expect(dialogs.boxes.map(({ detail }) => detail)).toEqual([
      'It is only in memory, and its table is lost when it is detached. To keep it, choose Save to Database File on its right-click menu first.',
      'It is only in memory, and its 1,200 tables are lost when it is detached. To keep them, choose Save to Database File on its right-click menu first.'
    ])
  })
})

describe('the question before the database engine is restarted', () => {
  it.each([[0, true], [1, false]])('answers button %i with %s', async (button, answer) => {
    dialogs.response = button
    expect(await ask('dialog:confirmRestartEngine', ['This is lost.'])).toBe(answer)
  })

  it('says what is lost, a line each, and does nothing on Enter and Escape', async () => {
    await ask('dialog:confirmRestartEngine', ['This is lost.', 'And this.', 7])
    expect(dialogs.boxes[0]).toMatchObject({
      message: 'Restart the database engine?',
      detail: 'This is lost.\nAnd this.',
      buttons: ['Restart', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    })
  })
})

describe('the question before a save goes over a file that has changed', () => {
  it.each([[0, 'overwrite'], [1, 'reload'], [2, 'cancel']])('answers button %i with %s', async (button, answer) => {
    dialogs.response = button
    expect(await ask('dialog:confirmOverwrite', 'a.sql', false)).toBe(answer)
  })

  it('loses neither text to Enter or Escape, and says what each way out does with them', async () => {
    await ask('dialog:confirmOverwrite', 'a.sql', false)
    const [box] = dialogs.boxes
    expect(box.buttons).toEqual(['Overwrite', 'Reload from Disk', 'Cancel'])
    expect([box.defaultId, box.cancelId]).toEqual([2, 2])
    expect(box.message).toBe('a.sql was changed outside Query Workshop.')
    expect(box.detail).toMatch(/Reload from Disk replaces the text in the query window .* Undo brings the text back/)
    expect(box.detail).not.toMatch(/incomplete/)
  })

  it('warns of reloading a file that a save of its own did not finish', async () => {
    await ask('dialog:confirmOverwrite', 'a.sql', true)
    expect(dialogs.boxes[0].message).toBe('a.sql has changed since it was last saved here.')
    expect(dialogs.boxes[0].detail).toMatch(/last save of this file did not finish[\s\S]*Reload from Disk[\s\S]*may be incomplete/)
  })
})

describe('a script file', () => {
  it('is read with its real path, as a dropped file or one from an earlier session may be known by another', async () => {
    writeFileSync(join(real, 'a.sql'), 'select 1;')
    expect(await ask('file:read', join(link, 'a.sql'))).toMatchObject({ text: 'select 1;', path: join(real, 'a.sql') })
  })

  it('is written once what the page has stored is on disk, and the page told what became of it', async () => {
    const path = join(real, 'a.sql')
    writeFileSync(path, 'select 1;')
    const held: string[] = []
    window!.webContents.session.flushStorageData = () => void held.push(readFileSync(path, 'utf8'))
    const { stamp } = (await ask('file:read', path)) as TextFile
    expect(await ask('file:write', path, 'select 22;', 'utf8', stamp)).toMatchObject({ written: true })
    expect(held).toEqual(['select 1;'])
    // Changed since the stamp: nothing is written.
    expect(await ask('file:write', path, 'select 3;', 'utf8', stamp)).toEqual({ written: false })
    // Without a stamp it is, and something that is no stamp is as none.
    expect(await ask('file:write', path, 'select 3;', 'utf8', { size: 'x' })).toMatchObject({ written: true })
    expect(readFileSync(path, 'utf8')).toBe('select 3;')
    await expect(ask('file:write', path, 'x', 'latin1')).rejects.toThrow('Not allowed.')
  })

  it('is gone only where its folder can be seen', async () => {
    writeFileSync(join(real, 'a.sql'), '')
    expect(await ask('file:gone', join(real, 'a.sql'))).toBe(false)
    expect(await ask('file:gone', join(real, 'b.sql'))).toBe(true)
    expect(await ask('file:gone', join(real, 'away', 'b.sql'))).toBe(false)
  })
})

describe('Save Results As', () => {
  it('writes what the page sends to the file that was picked', async () => {
    const path = join(real, 'r.csv')
    dialogs.picked = [path]
    const started = (await ask('export:start', 'r.csv')) as { id: number; path: string }
    expect(started.path).toBe(path)
    await ask('export:write', started.id, 'a\n1\n')
    expect(existsSync(path)).toBe(false)
    await ask('export:end', started.id, true)
    expect(readFileSync(path, 'utf8')).toBe('a\n1\n')
    await expect(ask('export:write', started.id, 'more')).rejects.toThrow()
    await expect(ask('export:write', 'x', 'more')).rejects.toThrow('This file is no longer open for saving.')
  })

  it('says in the dialog which of several results it is, from numbers and nothing else', async () => {
    for (const [which, title, message] of [
      [{ number: 2, count: 3 }, 'Save Results As - result 2 of 3', 'Save result 2 of 3 as'],
      [{ number: 2 }, 'Save Results As - result 2', 'Save result 2 as'],
      [undefined, 'Save Results As', undefined],
      [{ number: 'Your password', count: 3 }, 'Save Results As', undefined],
      [{ number: 1, count: 'x' }, 'Save Results As', undefined]
    ]) {
      dialogs.saved.length = 0
      await ask('export:start', 'r.csv', which)
      expect(dialogs.saved[0]).toMatchObject({ title })
      expect(dialogs.saved[0].message).toBe(message)
    }
  })

  it('makes no file for a Parquet file, which the engine writes under a name made here', async () => {
    dialogs.picked = [join(real, 'r.parquet')]
    const started = (await ask('export:start', 'r.parquet')) as { id: null; part: string }
    expect(started.id).toBeNull()
    expect(readdirSync(real)).toEqual([])
    // It belongs to that engine: its end removes the file, and the end of an older one does not.
    writeFileSync(started.part, 'half')
    await removeEngineParts({})
    expect(readdirSync(real)).toHaveLength(1)
    await removeEngineParts(engine)
    expect(readdirSync(real)).toEqual([])
  })

  it.each([
    ['was loaded again', () => exporting.pageReplaced()],
    ['crashed', () => void (window!.webContents.crashed = true)],
    ['went away with its window', () => void (window!.webContents.destroyed = true)],
    ['is no longer that of the window', () => void (window = new FakeWindow())]
  ])('starts no file for a page that %s while the dialog was up', async (_what, happens) => {
    for (const name of ['r.csv', 'r.parquet']) {
      dialogs.picked = [join(real, name)]
      dialogs.meanwhile = happens
      expect(await ask('export:start', name)).toBeNull()
    }
    expect(readdirSync(real)).toEqual([])
    expect(exportsOpenCount()).toBe(0)
  })

  // The superuser may write a read-only file all the same.
  it.skipIf(process.getuid?.() === 0)('refuses a file it could not replace before anything is written or run', async () => {
    const path = join(real, 'r.csv')
    writeFileSync(path, 'old', { mode: 0o444 })
    expect(statSync(path).mode & 0o200).toBe(0)
    dialogs.picked = [path]
    await expect(ask('export:start', 'r.csv')).rejects.toThrow('The file is read-only, or you do not have permission to change it.')
    expect(readdirSync(real)).toEqual(['r.csv'])
  })
})

// Not everybody may make a link to a file on Windows.
const fileLinks = ((): boolean => {
  try {
    symlinkSync(join(dir, 'nowhere'), join(dir, 'probe'), 'file')
    return true
  } catch {
    return false
  }
})()

it.runIf(fileLinks)('Save Results As writes the file a link leads to, next to which it is made', async () => {
  mkdirSync(join(real, 'there'))
  symlinkSync(join(real, 'there', 'target.csv'), join(real, 'latest.csv'), 'file')
  dialogs.picked = [join(real, 'latest.csv')]
  const started = (await ask('export:start', 'latest.csv')) as { id: number; path: string }
  // The page keeps the name that was chosen.
  expect(started.path).toBe(join(real, 'latest.csv'))
  expect(readdirSync(join(real, 'there'))).toHaveLength(1)
  await ask('export:write', started.id, 'x')
  await ask('export:end', started.id, true)
  expect(readdirSync(join(real, 'there'))).toEqual(['target.csv'])
})

it('nobody else can end a save or write to it', async () => {
  dialogs.picked = [join(real, 'r.csv')]
  const { id } = (await ask('export:start', 'r.csv')) as { id: number }
  const spy = vi.fn()
  await ipc.invoke('export:write', {}, id, 'theirs').then(spy)
  await ipc.invoke('export:end', {}, id, true)
  expect(spy).toHaveBeenCalledWith(undefined)
  expect(exportsOpenCount()).toBe(1)
  await ask('export:end', id, true)
  expect(readFileSync(join(real, 'r.csv'), 'utf8')).toBe('')
})
