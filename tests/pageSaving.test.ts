// @vitest-environment happy-dom
// Saving a query window to its file, as the page does it: a save that leaves the file incomplete, one that takes
// a while, a file another program has changed, and one that another query window is being saved to.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileStamp, QueryWorkshopApi, WriteOutcome } from '../src/shared/protocol'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const PATH = 'C:\\scripts\\q.sql'
const OTHER = 'C:\\scripts\\other.sql'
const before: FileStamp = { mtimeMs: 1, size: 9 }

/** What is kept of query windows on files, for a page that starts with them. */
const kept = (...windows: { id: string; path: string; sql: string; dirty?: boolean }[]): Record<string, string> => ({
  'queryworkshop.tabs': JSON.stringify({
    tabs: windows.map(({ id, path, dirty = false }) => ({
      id,
      title: path.slice(path.lastIndexOf('\\') + 1),
      database: 'memory',
      file: { path, encoding: 'utf8', stamp: before },
      dirty
    })),
    activeId: windows[0].id,
    nextNumber: 2
  }),
  ...Object.fromEntries(windows.map(({ id, sql }) => [`queryworkshop.sql.${id}`, sql]))
})

/** A page with a query window on a file, whose writes the test answers. */
async function onFile(main: Partial<QueryWorkshopApi> = {}, stored = kept({ id: 'q', path: PATH, sql: 'select 1' })) {
  const writes: { path: string; text: string; expected?: FileStamp; answer(outcome: WriteOutcome): Promise<void> }[] = []
  const app = await startPage({
    stored,
    main: {
      writeTextFile: (path, text, _encoding, expected) =>
        new Promise((resolve) => {
          writes.push({
            path,
            text,
            expected,
            answer: async (outcome) => {
              resolve(outcome)
              await settle()
            }
          })
        }),
      ...main
    }
  })
  return { app, writes, tab: (id = 'q') => app.tabs().find((each) => each.id === id) }
}

describe('a save that fails part-way and leaves the file incomplete', () => {
  const failed: WriteOutcome = { written: false, incomplete: 'EIO: the disk is gone\nmore', stamp: { mtimeMs: 5, size: 3 } }

  it('is said, and leaves the window changed and the file marked, for the next launch too', async () => {
    const { app, writes, tab } = await onFile()
    app.editor.type('q', 'select 2')
    await app.command('saveFile')
    await writes[0].answer(failed)
    expect(app.notice()).toEqual({
      text: 'Could not save "q.sql", and the file on disk may now be incomplete: EIO: the disk is gone',
      detail:
        `${PATH}\nEIO: the disk is gone\nmore\n\nThe save failed part-way, and what the file held before could not be put back. ` +
        'This query window has the only whole copy of the text. Save again, or use Save As to save it to another file.',
      error: true
    })
    expect(app.editor.handle.markUnsaved).toHaveBeenCalledWith('q')
    expect(app.editor.handle.markSaved).not.toHaveBeenCalled()
    expect(tab()).toMatchObject({ dirty: true, file: { path: PATH, incomplete: true, stamp: { mtimeMs: 5, size: 3 } } })
  })

  it('is saved over again without a question, going by the file as the failed save left it, and is whole then', async () => {
    const confirmOverwrite = vi.fn(async () => 'cancel' as const)
    const { app, writes, tab } = await onFile({ confirmOverwrite })
    app.editor.type('q', 'select 2')
    await app.command('saveFile')
    await writes[0].answer(failed)
    await app.command('saveFile')
    expect(writes[1]).toMatchObject({ path: PATH, text: 'select 2', expected: { mtimeMs: 5, size: 3 } })
    await writes[1].answer({ written: true, stamp: { mtimeMs: 6, size: 8 } })
    expect(tab()).toMatchObject({ dirty: false, file: { path: PATH, encoding: 'utf8', stamp: { mtimeMs: 6, size: 8 } } })
    expect(tab()!.file).not.toHaveProperty('incomplete')
    expect(confirmOverwrite).not.toHaveBeenCalled()
  })

  it('is told of in the question when its window is closed', async () => {
    const confirmSave = vi.fn(async () => 'cancel' as const)
    const { app, writes } = await onFile({ confirmSave })
    app.editor.type('q', 'select 2')
    await settle()
    await app.command('closeQuery')
    expect(confirmSave).toHaveBeenLastCalledWith('q.sql', false, undefined)
    await app.command('saveFile')
    await writes[0].answer(failed)
    await app.command('closeQuery')
    expect(confirmSave).toHaveBeenLastCalledWith('q.sql', true, undefined)
  })
})

describe('a save asked for as the one before it has just been written', () => {
  it('takes its turn, and does not take that one for the write of another program', async () => {
    const { app, writes } = await onFile()
    app.editor.type('q', 'select 2')
    await app.command('saveFile')
    await app.command('saveFile')
    // Two at once would each write over the file the other knew.
    expect(writes).toHaveLength(1)
    await writes[0].answer({ written: true, stamp: { mtimeMs: 2, size: 8 } })
    expect(writes[1].expected).toEqual({ mtimeMs: 2, size: 8 })
  })
})

describe('a file another program has changed', () => {
  it('is written over only once the user says so, and is known as saved then', async () => {
    const answers: ('overwrite' | 'cancel')[] = ['cancel', 'overwrite']
    const confirmOverwrite = vi.fn(async () => answers.shift()!)
    const { app, writes, tab } = await onFile({ confirmOverwrite })
    app.editor.type('q', 'select 2')
    await app.command('saveFile')
    expect(writes[0].expected).toEqual(before)
    await writes[0].answer({ written: false })
    expect(confirmOverwrite).toHaveBeenLastCalledWith('q.sql', false)
    // Called off, nothing is written, and the window keeps its changes.
    expect(writes).toHaveLength(1)
    expect(tab()!.dirty).toBe(true)
    await app.command('saveFile')
    await writes[1].answer({ written: false })
    expect(writes[2]).toMatchObject({ path: PATH, text: 'select 2', expected: undefined })
    await writes[2].answer({ written: true, stamp: { mtimeMs: 7, size: 8 } })
    expect(tab()).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 7, size: 8 } } })
    expect(app.notice()).toEqual({ text: 'Saved "q.sql" in C:\\scripts.', error: false })
  })
})

describe('what is typed while the file is being written', () => {
  const written: WriteOutcome = { written: true, stamp: { mtimeMs: 2, size: 8 } }
  /** Two query windows, of which the editor has not shown the second, `behind`, which has changes. */
  const two = kept({ id: 'q', path: PATH, sql: 'select 1' }, { id: 'behind', path: OTHER, sql: 'select 7', dirty: true })
  /** Closes the second from the tab strip, with the middle button, which does not show it. */
  const closeBehind = async (app: Awaited<ReturnType<typeof onFile>>['app']): Promise<void> => {
    app.one('[data-tab-id="behind"]').parentElement!.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    await settle()
  }

  it('stays unsaved, and closing the window asks about it again', async () => {
    const answers: ('save' | 'cancel')[] = ['save', 'cancel']
    const confirmSave = vi.fn(async () => answers.shift()!)
    const { app, writes, tab } = await onFile({ confirmSave })
    app.editor.type('q', 'select 2')
    await settle()
    await app.command('closeQuery')
    app.editor.type('q', 'select 2 -- and more')
    await writes[0].answer(written)
    expect(writes[0].text).toBe('select 2')
    expect(confirmSave).toHaveBeenCalledTimes(2)
    expect(tab()!.dirty).toBe(true)
  })

  it('is not asked about when there is none: the window is closed once it is saved', async () => {
    const confirmSave = vi.fn(async () => 'save' as const)
    const { app, writes, tab } = await onFile({ confirmSave })
    app.editor.type('q', 'select 2')
    await settle()
    await app.command('closeQuery')
    await writes[0].answer(written)
    expect(confirmSave).toHaveBeenCalledTimes(1)
    expect(tab()).toBeUndefined()
  })

  it('is kept and stays unsaved in a window the editor first shows while its file is written', async () => {
    const { app, writes, tab } = await onFile({}, two)
    await app.command('saveAll')
    expect(writes[0]).toMatchObject({ path: OTHER, text: 'select 7' })
    await app.goTo('behind')
    app.editor.type('behind', 'select 7 -- and more')
    await writes[0].answer(written)
    // Its text from before it was shown has no version the editor knows, so it is not marked as saved.
    expect(app.editor.handle.markSaved).not.toHaveBeenCalled()
    expect(app.editor.handle.markUnsaved).toHaveBeenCalledWith('behind')
    expect(tab('behind')!.dirty).toBe(true)
    expect(app.kept.get('queryworkshop.sql.behind')).toBe('select 7 -- and more')
  })

  it('is not taken for a change in a window that was shown meanwhile and left as it was', async () => {
    const { app, writes, tab } = await onFile({ confirmSave: async () => 'save' }, two)
    await closeBehind(app)
    await app.goTo('behind')
    await writes[0].answer(written)
    expect(tab('behind')).toBeUndefined()
  })
})

describe('Save All', () => {
  const three = kept(
    { id: 'q', path: PATH, sql: 'select 1', dirty: true },
    { id: 'same', path: 'C:\\scripts\\same.sql', sql: 'select 2' },
    { id: 'behind', path: OTHER, sql: 'select 7', dirty: true }
  )
  const written: WriteOutcome = { written: true, stamp: { mtimeMs: 2, size: 8 } }

  it('saves each window on a file that has changes, wherever it is, and says so once', async () => {
    const { app, writes, tab } = await onFile({}, three)
    await app.command('newQuery')
    const scratch = app.active()
    app.editor.type(scratch, 'select 9')
    await app.command('saveAll')
    await writes[0].answer(written)
    await writes[1].answer(written)
    expect(writes.map(({ path, text }) => [path, text])).toEqual([
      [PATH, 'select 1'],
      [OTHER, 'select 7']
    ])
    expect([tab('q')!.dirty, tab('behind')!.dirty]).toEqual([false, false])
    // The query without a file has no place to go to, and is not asked about.
    expect(tab(scratch)).toMatchObject({ file: null })
    expect(app.active()).toBe(scratch)
    expect(app.notice()).toEqual({ text: 'Saved 2 files.', detail: `${PATH}\n${OTHER}`, error: false })
    await app.command('saveAll')
    expect(app.notice()).toEqual({ text: 'No file has unsaved changes.', error: false })
    app.editor.type('q', 'select 3')
    await settle()
    await app.command('saveAll')
    await writes[2].answer(written)
    expect(app.notice()).toEqual({ text: 'Saved "q.sql" in C:\\scripts.', error: false })
  })

  it('goes on after one that could not be saved, or was called off, and says how many there were', async () => {
    const shown: string[] = []
    const { app, writes, tab } = await onFile({ confirmOverwrite: async (name) => (shown.push(`${name}: ${app.active()}`), 'cancel') }, three)
    await app.goTo('same')
    await app.command('saveAll')
    await writes[0].answer({ written: false })
    await writes[1].answer(written)
    // The window it was asked about was in front, and the one before it is again.
    expect(shown).toEqual(['q.sql: q'])
    expect(app.active()).toBe('same')
    expect(tab('q')!.dirty).toBe(true)
    expect(app.notice()).toMatchObject({ text: 'Saved 1 of 2 files.', error: false })
    await app.goTo('behind')
    app.editor.type('behind', 'select 8')
    await settle()
    await app.command('saveAll')
    await writes[2].answer(written)
    await writes[3].answer({ written: false, incomplete: 'The disk is full.' })
    expect(app.notice()).toMatchObject({ text: expect.stringMatching(/^Saved 1 of 2 files\. Could not save "other\.sql", and the file/), error: true })
  })
})

describe('a file that a query window is being saved to for the first time', () => {
  /** The page with the first query window being written to q.sql, on a drive that takes its time. */
  const saving = async () => {
    const writes: string[] = []
    let written: () => void = () => undefined
    const app = await startPage({
      main: {
        chooseSavePath: async () => 'C:\\q.sql',
        chooseFiles: async () => ['c:\\Q.sql'],
        readTextFile: async () => ({ text: 'half', encoding: 'utf8', converted: false, stamp: { mtimeMs: 1, size: 1 } }),
        writeTextFile: (_path: string, text: string) => {
          writes.push(text)
          return new Promise<WriteOutcome>((resolve) => (written = () => resolve({ written: true, stamp: { mtimeMs: 2, size: 1 } })))
        }
      }
    })
    const first = app.active()
    app.editor.type(first, 'the first')
    await app.command('saveFile')
    const finish = async (): Promise<void> => {
      written()
      await settle()
    }
    return { app, first, writes, finish }
  }

  it('is not written to by another window', async () => {
    const { app, first, writes, finish } = await saving()
    await app.command('newQuery')
    app.editor.type(app.active(), 'the second')
    await app.command('saveFileAs')
    expect(writes).toEqual(['the first'])
    expect(app.notice()?.text).toContain('"q.sql" is open in another query window.')
    await finish()
    expect(app.tabs().map((tab) => [tab.id === first, tab.file?.path])).toEqual([
      [true, 'C:\\q.sql'],
      [false, undefined]
    ])
  })

  it('is not opened in another window: the one being saved is gone to', async () => {
    const { app, first, finish } = await saving()
    await app.command('newQuery')
    await app.command('openFile')
    expect(app.active()).toBe(first)
    await finish()
    expect(app.tabs().map((tab) => tab.title)).toEqual(['q.sql', 'SQLQuery2.sql'])
  })
})
