// @vitest-environment happy-dom
// Scripts another program changes while they are open: looked at as the app gets the keyboard back, as one is opened
// again, and as one is saved over.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sameStamp } from '../src/shared/protocol'
import type { FileStamp, QueryWorkshopApi, TextFile } from '../src/shared/protocol'
import { SETTLING_MS } from '../src/renderer/src/scriptsOnDisk'
import { settle, startPage, stopPage } from './helpers/page'

afterEach(stopPage)

const pathOf = (id: string): string => `C:\\scripts\\${id}.sql`
const opened: FileStamp = { mtimeMs: 1, size: 8 }
const KEEPS = 'was changed outside Query Workshop. Its query window has unsaved changes and keeps them. Saving asks which text to keep.'

/** A page with query windows on files that all hold `select 1`, and the disk they are on. */
async function onDisk(ids = ['a'], main: Partial<QueryWorkshopApi> = {}, dirty: string[] = []) {
  const files = new Map(ids.map((id) => [pathOf(id), { text: 'select 1', stamp: opened, converted: false }]))
  const readTextFile = vi.fn(async (path: string): Promise<TextFile> => {
    const file = files.get(path)
    if (!file) throw new Error('ENOENT: no such file or directory')
    return { ...file, encoding: 'utf8' }
  })
  const app = await startPage({
    stored: {
      'queryworkshop.tabs': JSON.stringify({
        tabs: ids.map((id) => ({
          id,
          title: `${id}.sql`,
          database: 'memory',
          file: { path: pathOf(id), encoding: 'utf8', stamp: opened },
          dirty: dirty.includes(id)
        })),
        activeId: ids[0],
        nextNumber: 2
      }),
      ...Object.fromEntries(ids.map((id) => [`queryworkshop.sql.${id}`, 'select 1']))
    },
    main: { fileStamp: async (path) => files.get(path)?.stamp ?? null, readTextFile, ...main }
  })
  let writes = 1
  return {
    app,
    files,
    readTextFile,
    /** Another program writes the file of a window. */
    change: (id: string, text: string, converted = false): void => {
      writes++
      files.set(pathOf(id), { text, stamp: { mtimeMs: writes, size: text.length }, converted })
    },
    text: (id: string) => app.editor.handle.snapshot(id).text,
    tab: (id: string) => app.tabs().find((each) => each.id === id)
  }
}

describe('coming back to the app after another program has changed an open script', () => {
  it('shows a window without changes the new text, and says so once', async () => {
    const { app, change, text, tab } = await onDisk()
    change('a', 'select 2')
    await app.comeBack()
    expect(text('a')).toBe('select 2')
    expect(app.notice()).toMatchObject({
      text: 'Reloaded "a.sql", which was changed outside Query Workshop.',
      error: false
    })
    expect(tab('a')).toMatchObject({ dirty: false, file: { path: pathOf('a'), stamp: { mtimeMs: 2, size: 8 } } })
    await app.comeBack()
    expect(app.editor.handle.replaceText).toHaveBeenCalledTimes(1)
  })

  it('keeps the changes of a window, and tells of each change on disk once and not each time', async () => {
    const { app, change, text, tab } = await onDisk()
    app.editor.type('a', 'select 1 -- mine')
    await settle()
    change('a', 'select 2')
    await app.comeBack()
    expect(text('a')).toBe('select 1 -- mine')
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
    // The next save must still find that the file has changed.
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
    // The first action after coming back leaves the news, as it may be the click that brought the user back.
    await app.command('newQuery')
    await app.command('newQuery')
    await app.comeBack()
    expect(app.notice()).toBeNull()
    change('a', 'select 3')
    await app.comeBack()
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
  })

  it('tells of it at the start of the app too, where the window has changes, and as it is without', async () => {
    const files = { fileStamp: async () => ({ mtimeMs: 5, size: 9 }) }
    const { app, text, tab } = await onDisk(['a', 'b'], files, ['a'])
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
    expect(text('a')).toBe('select 1')
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
  })

  it('keeps the news through the click that brought the user back, and says it beside a problem that is shown', async () => {
    const { app, change } = await onDisk(['a', 'b'])
    change('a', 'select 2')
    await app.comeBack()
    const reloaded = 'Reloaded "a.sql", which was changed outside Query Workshop.'
    expect(app.notice()?.text).toBe(reloaded)
    await app.goTo('b')
    expect(app.notice()?.text).toBe(reloaded)
    await app.goTo('a')
    expect(app.notice()).toBeNull()

    change('b', 'select 2')
    await app.comeBack()
    await app.command('execute')
    expect(app.notice()?.text).toBe('Reloaded "b.sql", which was changed outside Query Workshop.')
    await app.end()
    await app.command('newQuery')
    expect(app.notice()).toBeNull()

    app.told.open!(pathOf('gone'), false)
    await settle()
    const problem = 'Could not open "gone.sql": ENOENT: no such file or directory'
    expect(app.notice()).toMatchObject({ text: problem, error: true })
    change('a', 'select 3')
    await app.comeBack()
    expect(app.notice()).toMatchObject({ text: `${problem} ${reloaded}`, error: true })
    expect(app.notice()?.detail).toContain(pathOf('gone'))
    expect(app.notice()?.detail).toContain(pathOf('a'))
  })

  it('says how a run started just after coming back ended, in place of the news', async () => {
    const { app, change } = await onDisk(['a'])
    const ends = [
      [{ status: 'ok' }, 'Query executed successfully.'],
      [{ status: 'error' }, 'Query completed with errors.'],
      [{ status: 'cancelled' }, 'Query was cancelled.']
    ] as const
    for (const [index, [how, said]] of ends.entries()) {
      // Longer each time, as a file that becomes shorter is looked at again a moment later.
      change('a', `select ${'1'.repeat(index + 2)}`)
      await app.comeBack()
      await app.command('execute')
      // Until the run ends, the news it may have been started with stays.
      expect(app.status()).toBe('Reloaded "a.sql", which was changed outside Query Workshop.')
      await app.end(how)
      expect(app.notice()).toBeNull()
      expect(app.status()).toBe(said)
    }
  })

  it('keeps a problem said beside news when newer news comes, until the user does something', async () => {
    const { app, change } = await onDisk(['a', 'b'])
    app.told.open!(pathOf('gone'), false)
    await settle()
    const problem = 'Could not open "gone.sql": ENOENT: no such file or directory'
    change('a', 'select 2')
    await app.comeBack()
    expect(app.notice()?.text).toBe(`${problem} Reloaded "a.sql", which was changed outside Query Workshop.`)
    change('b', 'select 2')
    await app.comeBack()
    expect(app.notice()).toMatchObject({
      text: `${problem} "b.sql" ${KEEPS}`,
      error: true
    })
    expect(app.notice()?.detail).toContain(pathOf('gone'))
    expect(app.notice()?.detail).toContain(pathOf('b'))
    await app.command('newQuery')
    change('a', 'select 3')
    await app.comeBack()
    expect(app.notice()?.text).toBe(`${problem} Reloaded "a.sql", which was changed outside Query Workshop.`)
    await app.command('newQuery')
    await app.command('newQuery')
    expect(app.notice()).toBeNull()
  })

  it('looks at one file at a time, also when asked to twice, and says all of it in one notice', async () => {
    let underWay = 0
    let most = 0
    const disk = await onDisk(['a', 'b'], {
      fileStamp: async (path) => {
        most = Math.max(most, ++underWay)
        await new Promise((resolve) => setImmediate(resolve))
        underWay--
        return disk?.files.get(path)?.stamp ?? null
      }
    })
    const { app, change } = disk
    await settle()
    // The files of the windows from the last session are looked at together, as the page starts.
    most = 0
    app.editor.type('a', 'select 1 -- mine')
    await app.goTo('b')
    change('a', 'select 2')
    change('b', 'select 2')
    window.dispatchEvent(new Event('focus'))
    await app.comeBack()
    await settle()
    expect(most).toBe(1)
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS} Reloaded "b.sql", which was changed outside Query Workshop.`)
  })

  it('changes nothing for a file that is out of reach or cannot be read, and says nothing of one written again as it was', async () => {
    const { app, files, change, text, tab, readTextFile } = await onDisk()
    files.delete(pathOf('a'))
    await app.comeBack()
    change('a', 'select 2')
    readTextFile.mockRejectedValueOnce(new Error('EBUSY'))
    await app.comeBack()
    expect(text('a')).toBe('select 1')
    expect(app.notice()).toBeNull()
    change('a', 'select 1')
    await app.comeBack()
    expect(app.notice()).toBeNull()
    // It is known as it is now, so that saving does not ask.
    expect(tab('a')?.file).toMatchObject({ stamp: { mtimeMs: 3 } })
  })

  it('leaves a window alone that is typed in while its file is read', async () => {
    const answers: ((file: TextFile) => void)[] = []
    const { app, change, text } = await onDisk(['a'], {
      readTextFile: () => new Promise((resolve) => answers.push(resolve))
    })
    change('a', 'select 2')
    await app.comeBack()
    app.editor.type('a', 'select 1 -- typed')
    answers[0]({ text: 'select 2', encoding: 'utf8', converted: false, stamp: { mtimeMs: 2, size: 8 } })
    await settle()
    expect(text('a')).toBe('select 1 -- typed')
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
  })

  it('waits for a dialog to be closed, and leaves a file alone that is being saved', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    let written: () => void = () => undefined
    const { app, change, text } = await onDisk(['a'], {
      writeTextFile: () =>
        new Promise((resolve) => (written = () => resolve({ written: true, stamp: { mtimeMs: 9, size: 8 } })))
    })
    const dialog = document.body.appendChild(document.createElement('dialog'))
    dialog.setAttribute('open', '')
    change('a', 'select 2')
    await app.comeBack()
    expect(text('a')).toBe('select 1')
    dialog.remove()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(text('a')).toBe('select 2')

    await app.command('saveFile')
    // As the write of the app's own save looks from outside while it is under way.
    change('a', 'select')
    await app.comeBack()
    expect(text('a')).toBe('select 2')
    written()
    await settle()
    expect(text('a')).toBe('select 2')
  })

  it('says of a file that is not UTF-8 that saving will make it so, as a problem that stays', async () => {
    const { app, change } = await onDisk()
    change('a', 'select 2', true)
    await app.comeBack()
    expect(app.notice()).toMatchObject({
      text:
        'Reloaded "a.sql", which was changed outside Query Workshop. ' +
        '"a.sql" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.',
      error: true
    })
  })

  it('says of a file that is not UTF-8 beside one found empty, also when that is found on a later return', async () => {
    const CONVERTED = '"a.sql" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.'
    const EMPTIED = '"b.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.'
    for (const together of [true, false]) {
      const { app, change } = await onDisk(['a', 'b'])
      vi.useFakeTimers({ toFake: ['setTimeout'] })
      change('a', "select 'café'", true)
      if (!together) {
        await app.comeBack()
        await settle()
      }
      change('b', '')
      await app.comeBack()
      await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
      await settle()
      const notice = app.notice()
      expect(notice?.text).toContain(EMPTIED)
      expect(notice?.text).toContain(CONVERTED)
      expect(notice?.error).toBe(true)
      vi.useRealTimers()
      stopPage()
    }
  })

  it('says once that a file is not UTF-8, beside only the newest news, however often the user comes back', async () => {
    const { app, change } = await onDisk(['a', 'b', 'c'])
    const converted =
      'Reloaded "a.sql", which was changed outside Query Workshop. ' +
      '"a.sql" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.'
    // The user types in another window between the returns, which leaves what was said where it is.
    await app.goTo('c')
    await app.goTo('b')
    for (let time = 1; time <= 4; time++) {
      // Longer each time, as a file that becomes shorter is looked at again a moment later.
      change('a', `select '${'é'.repeat(time)}'`, true)
      await app.comeBack()
      expect(app.notice()).toMatchObject({ text: converted, error: true })
      app.editor.type('b', `select ${time}`)
      await settle()
    }
    for (const text of ['select 22', 'select 333']) {
      change('c', text)
      await app.comeBack()
      expect(app.notice()?.text).toBe(`${converted} Reloaded "c.sql", which was changed outside Query Workshop.`)
    }
    change('a', `select '${'é'.repeat(5)}'`, true)
    await app.comeBack()
    expect(app.notice()?.text).toBe(converted)
  })

  it('counts the files where there are several', async () => {
    const { app, change } = await onDisk(['a', 'b'])
    await app.goTo('b')
    change('a', 'select 2')
    change('b', 'select 2')
    await app.comeBack()
    const notice = app.notice()
    expect(notice?.text).toBe('Reloaded 2 scripts that were changed outside Query Workshop.')
    expect(notice?.detail).toContain(`${pathOf('a')}\n${pathOf('b')}`)
  })
})

describe('a script whose file is deleted, moved or renamed', () => {
  const GONE =
    '"a.sql" was deleted, moved or renamed outside Query Workshop. Its query window keeps the text as unsaved changes, ' +
    'and Save writes the file again.'

  /** A page whose files are gone once they are deleted, with the questions asked as windows close, which are cancelled. */
  const deletable = async (ids = ['a'], dirty: string[] = [], main: Partial<QueryWorkshopApi> = {}) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const confirmSave = vi.fn(async (_name: string, _incomplete?: boolean, _lost?: 'gone' | 'emptied'): Promise<'save' | 'cancel'> => 'cancel')
    const fileIsGone = async (path: string): Promise<boolean> => !disk.files.has(path)
    const disk = await onDisk(ids, { confirmSave, fileIsGone, ...main }, dirty)
    /** The user comes back, and what is looked at again a moment later has been. */
    const comeBack = async (): Promise<void> => {
      await disk.app.comeBack()
      await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
      await settle()
    }
    return { ...disk, confirmSave, comeBack }
  }

  it('counts as changed, which is said once and again only when the file is asked for', async () => {
    const { app, files, tab, text, comeBack } = await deletable()
    files.delete(pathOf('a'))
    await comeBack()
    expect(app.notice()).toEqual({ text: GONE, detail: `No longer there:\n${pathOf('a')}`, error: false })
    expect(tab('a')).toMatchObject({ dirty: true, file: { path: pathOf('a'), lost: 'gone' } })
    expect(text('a')).toBe('select 1')
    await app.command('newQuery')
    await app.command('newQuery')
    await comeBack()
    expect(app.notice()).toBeNull()
    app.told.open!(pathOf('a'), false)
    await settle()
    expect(app.active()).toBe('a')
    expect(app.notice()?.text).toBe(GONE)
  })

  it('is asked about when it is closed, also when the file went while the app was in front', async () => {
    const { app, files, tab, confirmSave } = await deletable()
    files.delete(pathOf('a'))
    await app.command('closeQuery')
    expect(confirmSave).toHaveBeenLastCalledWith('a.sql', false, 'gone')
    expect(tab('a')).toMatchObject({ dirty: true, file: { lost: 'gone' } })
  })

  it('is not kept from closing by a drive that does not answer', async () => {
    const { app, tab, confirmSave } = await deletable(['a', 'b'], [], { fileIsGone: () => new Promise(() => undefined) })
    await app.command('closeQuery')
    expect(tab('a')).toBeDefined()
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(tab('a')).toBeUndefined()
    expect(confirmSave).not.toHaveBeenCalled()
  })

  it('is saved to its file again without a question, and has no changes then', async () => {
    const confirmOverwrite = vi.fn(async () => 'cancel' as const)
    const writeTextFile = vi.fn(async () => ({ written: true, stamp: { mtimeMs: 50, size: 8 } }) as const)
    const { app, files, tab, comeBack } = await deletable(['a'], [], { confirmOverwrite, writeTextFile })
    files.delete(pathOf('a'))
    await comeBack()
    await app.command('saveFile')
    expect(writeTextFile).toHaveBeenCalledWith(pathOf('a'), 'select 1', 'utf8', opened)
    expect(tab('a')!.dirty).toBe(false)
    expect(tab('a')!.file).not.toHaveProperty('gone')
  })

  it('has no changes any more once the file is back as it was, and only its own where it was typed in', async () => {
    const { app, files, tab, text, confirmSave, comeBack } = await deletable(['a', 'b'])
    const { stamp, ...file } = files.get(pathOf('a'))!
    files.delete(pathOf('a'))
    await comeBack()
    files.set(pathOf('a'), { ...file, stamp })
    await comeBack()
    expect(tab('a')!.dirty).toBe(false)
    expect(tab('a')!.file).not.toHaveProperty('gone')

    // Also when it is written anew, as by going to another branch in git and back.
    files.delete(pathOf('a'))
    await comeBack()
    files.set(pathOf('a'), { ...file, stamp: { mtimeMs: 60, size: 8 } })
    await comeBack()
    expect(tab('a')).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 60 } } })

    files.delete(pathOf('a'))
    await comeBack()
    app.editor.type('a', 'select 1 -- mine')
    files.set(pathOf('a'), { ...file, stamp: { mtimeMs: 60, size: 8 } })
    await comeBack()
    expect(tab('a')!.dirty).toBe(true)
    expect(text('a')).toBe('select 1 -- mine')
    await app.command('closeQuery')
    expect(confirmSave).toHaveBeenLastCalledWith('a.sql', false, undefined)
  })

  it('shows the new text of a file that was missing only while another program saved it, and is not told it was gone', async () => {
    const { app, files, change, tab, text } = await deletable()
    files.delete(pathOf('a'))
    await app.comeBack()
    change('a', 'select 2')
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(app.notice()).toBeNull()
    expect(tab('a')!.dirty).toBe(false)
    await app.comeBack()
    expect(text('a')).toBe('select 2')
    expect(tab('a')!.dirty).toBe(false)
  })

  it('shows the new text also when the file was missing for longer, and Undo brings the old one back as unsaved', async () => {
    const { app, files, change, tab, text, comeBack } = await deletable()
    files.delete(pathOf('a'))
    await comeBack()
    change('a', 'select 2')
    await comeBack()
    expect(text('a')).toBe('select 2')
    expect(app.notice()?.text).toBe('Reloaded "a.sql", which was changed outside Query Workshop.')
    app.editor.undo('a')
    await settle()
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
  })

  it('keeps its own changes when the file comes back with another text', async () => {
    const { app, files, change, tab, text, comeBack } = await deletable()
    app.editor.type('a', 'select 1 -- mine')
    await settle()
    files.delete(pathOf('a'))
    await comeBack()
    expect(app.notice()?.text).toBe(GONE)
    change('a', 'select 2')
    await comeBack()
    expect(text('a')).toBe('select 1 -- mine')
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
  })

  it('is not said to be gone any more once it is back, while others that are gone still are', async () => {
    const { app, files, comeBack } = await deletable(['a', 'b'])
    const [a, b] = ['a', 'b'].map((id) => ({ ...files.get(pathOf(id))! }))
    files.clear()
    await comeBack()
    expect(app.notice()?.text).toContain('2 scripts were deleted')
    files.set(pathOf('b'), b)
    await comeBack()
    expect(app.notice()?.text).toBe(GONE)
    files.set(pathOf('a'), a)
    await comeBack()
    expect(app.notice()).toBeNull()
  })

  it('leaves the problem it was said beside when it is not said to be gone any more', async () => {
    const { app, files, comeBack } = await deletable(['a', 'b'])
    const [a, b] = ['a', 'b'].map((id) => ({ ...files.get(pathOf(id))! }))
    app.told.open!(pathOf('nowhere'), false)
    await settle()
    const problem = app.notice()!.text
    files.clear()
    await comeBack()
    expect(app.notice()?.text).toContain(`${problem} 2 scripts were deleted`)
    files.set(pathOf('b'), b)
    await comeBack()
    expect(app.notice()?.text).toBe(`${problem} ${GONE}`)
    files.set(pathOf('a'), a)
    await comeBack()
    expect(app.notice()).toMatchObject({ text: problem, error: true })
  })

  it('still counts as changed when the file comes back empty, as its text is nowhere else, until it has text again', async () => {
    const { app, files, change, tab, text, comeBack } = await deletable()
    files.delete(pathOf('a'))
    await comeBack()
    change('a', '')
    await comeBack()
    expect(app.notice()?.text).toBe(
      '"a.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.'
    )
    expect(tab('a')!.dirty).toBe(true)
    expect(text('a')).toBe('select 1')
    await app.command('newQuery')
    await app.command('newQuery')
    await comeBack()
    expect(app.notice()).toBeNull()
    change('a', 'select 2')
    await comeBack()
    expect(text('a')).toBe('select 2')
    expect(tab('a')!.dirty).toBe(false)
  })

  it('says of several files at once how many there are, those of windows not shown yet too', async () => {
    const { app, files, tab, comeBack } = await deletable(['a', 'b'])
    const { ...b } = files.get(pathOf('b'))!
    files.clear()
    await comeBack()
    expect(app.notice()?.text).toBe(
      '2 scripts were deleted, moved or renamed outside Query Workshop. Their query windows keep the texts as unsaved ' +
        'changes, and Save writes each file again.'
    )
    files.set(pathOf('b'), b)
    await comeBack()
    expect(tab('a')!.dirty).toBe(true)
    expect(tab('b')!.dirty).toBe(false)
  })
})

describe('a script whose file another program empties', () => {
  const EMPTIED =
    '"a.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.'
  /** Longer than a file that was found empty is looked at again. */
  const LONG = 40_000

  /** A page whose time the test moves on, with the questions asked as windows close, which are cancelled. */
  const emptiable = async (ids = ['a'], main: Partial<QueryWorkshopApi> = {}) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const confirmSave = vi.fn(async (..._asked: unknown[]): Promise<'save' | 'cancel'> => 'cancel')
    const disk = await onDisk(ids, { confirmSave, ...main })
    const after = async (ms = SETTLING_MS * 3): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms)
      await settle()
    }
    const comeBack = async (): Promise<void> => {
      await disk.app.comeBack()
      await after()
    }
    const close = async (): Promise<void> => {
      await disk.app.command('closeQuery')
      await after()
    }
    return { ...disk, confirmSave, after, comeBack, close }
  }

  it('is asked about as it closes, also when that happened while the app was in front', async () => {
    const { change, tab, text, confirmSave, close } = await emptiable(['a', 'b'])
    change('a', '')
    await close()
    expect(confirmSave).toHaveBeenLastCalledWith('a.sql', false, 'emptied')
    expect(tab('a')).toMatchObject({ dirty: true, file: { lost: 'emptied', stamp: opened } })
    expect(text('a')).toBe('select 1')
  })

  it('counts as changed also where only the mark of an encoding is left in the file', async () => {
    const { app, files, tab, comeBack } = await emptiable()
    files.set(pathOf('a'), { text: '', stamp: { mtimeMs: 9, size: 3 }, converted: false })
    await comeBack()
    expect(app.notice()?.text).toBe(EMPTIED)
    expect(tab('a')!.dirty).toBe(true)
  })

  it('is closed without a question where the file is filled meanwhile, or has been since it was found empty', async () => {
    const { app, change, tab, confirmSave, after, comeBack, close } = await emptiable(['a', 'b', 'c'])
    change('a', '')
    await app.command('closeQuery')
    change('a', 'select 2')
    await after()
    expect(tab('a')).toBeUndefined()

    const next = app.active()
    change(next, '')
    await comeBack()
    expect(tab(next)!.dirty).toBe(true)
    change(next, 'select 2')
    await close()
    expect(tab(next)).toBeUndefined()
    expect(confirmSave).not.toHaveBeenCalled()
  })

  it.each([
    ['the same text', 'select 1', null],
    ['another text', 'select 2', 'Reloaded "a.sql", which was changed outside Query Workshop.']
  ])('has no changes any more once the file has %s, also when the user stays in the app', async (_what, filled, said) => {
    const { app, change, tab, text, after, comeBack } = await emptiable()
    change('a', '')
    await comeBack()
    expect(app.notice()?.text).toBe(EMPTIED)
    expect(tab('a')!.dirty).toBe(true)
    change('a', filled)
    await after(LONG)
    expect(app.notice()?.text ?? null).toBe(said)
    expect(text('a')).toBe(filled)
    expect(tab('a')).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 3 } } })
    expect(tab('a')!.file).not.toHaveProperty('emptied')
  })

  it('takes the new text also in a window that was only shown once its file was empty', async () => {
    const { app, change, tab, text, comeBack } = await emptiable(['a', 'b'])
    change('b', '')
    await comeBack()
    await app.goTo('b')
    expect(tab('b')!.dirty).toBe(true)
    change('b', 'select 2')
    await comeBack()
    expect(text('b')).toBe('select 2')
    expect(tab('b')!.dirty).toBe(false)
  })

  it('keeps what was typed in the window as changes once the file has text again', async () => {
    const { app, change, tab, text, comeBack } = await emptiable()
    app.editor.type('a', 'select 1 -- mine')
    await settle()
    change('a', '')
    await comeBack()
    expect(app.notice()?.text).toBe(EMPTIED)
    change('a', 'select 2')
    await comeBack()
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
    expect(text('a')).toBe('select 1 -- mine')
    expect(tab('a')!.dirty).toBe(true)
    expect(tab('a')!.file).not.toHaveProperty('emptied')
  })

  it('has its text when it is reopened, which counts as changed until the file has text again', async () => {
    const { app, change, tab, text, after, close } = await emptiable(['a', 'b'])
    await close()
    expect(tab('a')).toBeUndefined()
    change('a', '')
    await app.command('reopenQuery')
    const id = app.active()
    expect(app.notice()?.text).toBe('a.sql was opened with the text it had, as its file has been emptied. Saving asks which text to keep.')
    expect(text(id)).toBe('select 1')
    expect(tab(id)).toMatchObject({ title: 'a.sql', dirty: true, file: { path: pathOf('a'), stamp: opened } })
    change('a', 'select 2')
    await after(LONG)
    expect(text(id)).toBe('select 2')
    expect(tab(id)!.dirty).toBe(false)
  })
})

describe('a script whose file went while the app was closed', () => {
  /** A page started again with what `kept` has, on a disk with these files. */
  const relaunch = async (kept: Map<string, string>, files: Map<string, TextFile>) => {
    stopPage()
    const app = await startPage({
      stored: Object.fromEntries(kept),
      main: {
        fileStamp: async (path) => files.get(path)?.stamp ?? null,
        fileIsGone: async (path) => !files.has(path),
        readTextFile: async (path) => files.get(path)!
      }
    })
    return { app, tab: () => app.tabs()[0] }
  }
  const file = (text: string, mtimeMs: number): TextFile => ({ text, encoding: 'utf8', converted: false, stamp: { mtimeMs, size: text.length } })

  it('counts as changed, which is said at that launch and not at the next, until the file is back', async () => {
    const first = await onDisk()
    const files = new Map<string, TextFile>()
    let { app, tab } = await relaunch(first.app.kept, files)
    await vi.waitFor(() => expect(app.notice()?.text).toContain('"a.sql" was deleted, moved or renamed'), { timeout: 10_000 })
    await vi.waitFor(() => expect(tab()).toMatchObject({ dirty: true, file: { lost: 'gone' } }))

    ;({ app, tab } = await relaunch(app.kept, files))
    await settle()
    expect(app.notice()).toBeNull()
    expect(tab().dirty).toBe(true)

    files.set(pathOf('a'), file('select 1', 70))
    ;({ app, tab } = await relaunch(app.kept, files))
    await settle()
    expect(app.notice()).toBeNull()
    expect(tab()).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 70 } } })
    expect(tab().file).not.toHaveProperty('gone')
  })
})

describe('a window with text selected in it, which F5 would run', () => {
  /** A page whose saves find whether another program has changed the file since the window had it. */
  const guarded = async () => {
    const confirmOverwrite = vi.fn(async () => 'cancel' as const)
    const disk = await onDisk(['a'], {
      confirmOverwrite,
      writeTextFile: async (path, _text, _encoding, stamp) => {
        const now = disk.files.get(path)!.stamp
        return stamp && !sameStamp(stamp, now) ? { written: false } : { written: true, stamp: { mtimeMs: 99, size: 1 } }
      }
    })
    return { ...disk, confirmOverwrite }
  }

  it('is not reloaded where that would change what is selected: that is told, and saving asks first', async () => {
    const { app, change, text, tab, confirmOverwrite } = await guarded()
    app.editor.select('a')
    change('a', 'delete from t')
    await app.comeBack()
    expect(text('a')).toBe('select 1')
    expect(app.notice()?.text).toBe(
      '"a.sql" was changed outside Query Workshop. Its query window was not reloaded, as that would change the text ' +
        'selected in it. Saving asks which text to keep.'
    )
    expect(tab('a')).toMatchObject({ dirty: false, file: { stamp: opened } })
    await app.command('saveFile')
    expect(confirmOverwrite).toHaveBeenCalledTimes(1)

    // With nothing selected any more, the next time the user comes back shows the file as it is.
    app.editor.select('a', false)
    await app.comeBack()
    expect(text('a')).toBe('delete from t')
  })
})

describe('Undo of a script that was reloaded because another program changed it', () => {
  it('takes the window back to the file it had, so that saving asks before it writes over the other program', async () => {
    const writeTextFile = vi.fn(async () => ({ written: true, stamp: { mtimeMs: 50, size: 8 } }) as const)
    const { app, change, text, tab } = await onDisk(['a'], { writeTextFile })
    change('a', 'select 2')
    await app.comeBack()
    expect(text('a')).toBe('select 2')
    app.editor.undo('a')
    await settle()
    expect(text('a')).toBe('select 1')
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
    // Redo gives it the file as it is again.
    app.editor.undo('a', false)
    await settle()
    expect(tab('a')).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 2 } } })
    app.editor.undo('a')
    await settle()
    // The save goes by the file as the window had it, which the main process finds changed, and asks about.
    await app.command('saveFile')
    expect(writeTextFile).toHaveBeenCalledWith(pathOf('a'), 'select 1', 'utf8', opened)
  })

  it('changes nothing of the file once the window has been saved since', async () => {
    const writeTextFile = vi.fn(async () => ({ written: true, stamp: { mtimeMs: 50, size: 8 } }) as const)
    const { app, change, tab } = await onDisk(['a'], { writeTextFile })
    change('a', 'select 2')
    await app.comeBack()
    await app.command('saveFile')
    app.editor.undo('a')
    await settle()
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: { mtimeMs: 50 } } })
  })
})

describe('a script that another program is still writing as the user comes back', () => {
  /** A page with a window on a file whose reads and looks the test answers, as the file is at the moment. */
  const writing = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const disk = await onDisk()
    return disk
  }

  it('is reloaded only once it has been written to its end, when it was emptied first', async () => {
    const { app, change, text, tab } = await writing()
    change('a', '')
    await app.comeBack()
    // Emptied, as by a program that saves by writing the file again: it is looked at again before it is taken.
    expect(text('a')).toBe('select 1')
    change('a', 'select 1 -- and more')
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(text('a')).toBe('select 1 -- and more')
    expect(tab('a')).toMatchObject({ file: { stamp: { size: 'select 1 -- and more'.length } } })
  })

  it('is not taken while it stays empty, which is said once, and saving asks first; it is once it has been written', async () => {
    const confirmOverwrite = vi.fn(async () => 'cancel' as const)
    const disk = await onDisk(['a'], {
      confirmOverwrite,
      writeTextFile: async (path, _text, _encoding, stamp) => {
        const now = disk.files.get(path)!.stamp
        return stamp && !sameStamp(stamp, now) ? { written: false } : { written: true, stamp: { mtimeMs: 99, size: 1 } }
      }
    })
    const { app, change, text, tab } = disk
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    change('a', '')
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(text('a')).toBe('select 1')
    expect(app.notice()).toMatchObject({
      text: '"a.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.',
      error: false
    })
    expect(tab('a')).toMatchObject({ dirty: true, file: { stamp: opened } })
    await app.command('newQuery')
    await app.command('newQuery')
    await app.goTo('a')
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(app.notice()).toBeNull()
    await app.command('saveFile')
    expect(confirmOverwrite).toHaveBeenCalledTimes(1)

    change('a', 'select 1;\nselect 2;')
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(text('a')).toBe('select 1;\nselect 2;')
    expect(tab('a')!.dirty).toBe(false)
  })

  it('is taken empty by a window that is empty itself', async () => {
    const { app, change, text } = await writing()
    app.editor.type('a', '')
    await app.command('saveFile')
    change('a', '')
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(text('a')).toBe('')
    expect(app.notice()?.text).not.toContain('emptied')
  })

  it('is read again when it changed while it was read, and left alone while it keeps changing', async () => {
    const { app, files, change, text, readTextFile } = await writing()
    change('a', 'select 2')
    // Read as it was, and written to meanwhile.
    readTextFile.mockImplementationOnce(async () => {
      const read = { ...files.get(pathOf('a'))!, encoding: 'utf8' as const }
      change('a', 'select 2 -- whole')
      return read
    })
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 3)
    await settle()
    expect(text('a')).toBe('select 2 -- whole')

    readTextFile.mockImplementation(async (path: string) => {
      const read = { ...files.get(path)!, encoding: 'utf8' as const }
      change('a', `${read.text}-`)
      return read
    })
    await app.comeBack()
    await vi.advanceTimersByTimeAsync(SETTLING_MS * 20)
    await settle()
    expect(text('a')).toBe('select 2 -- whole')
  })
})

describe('opening a script that is open already', () => {
  it('goes to its window and shows it as it is on disk now, or tells again that it kept its changes', async () => {
    const { app, change, text } = await onDisk(['a', 'b'], { chooseFiles: async () => [pathOf('a')] })
    await app.goTo('b')
    change('a', 'select 2')
    await app.command('openFile')
    expect(app.active()).toBe('a')
    expect(text('a')).toBe('select 2')
    expect(app.notice()?.text).toBe('Reloaded "a.sql", which was changed outside Query Workshop.')

    app.editor.type('a', 'select 2 -- mine')
    change('a', 'select 3')
    await app.comeBack()
    await app.goTo('b')
    app.told.open!(pathOf('a'), false)
    await settle()
    expect(app.active()).toBe('a')
    expect(app.notice()?.text).toBe(`"a.sql" ${KEEPS}`)
    expect(text('a')).toBe('select 2 -- mine')
  })
})

describe('Reload from Disk, as the answer to whether to save over a changed file', () => {
  /** A page whose saves find that another program has changed the file, and are told to reload it. */
  const reloading = async (ids: string[], dirty: string[] = []) => {
    const writeTextFile = vi.fn(async () => ({ written: false }) as const)
    const main = { writeTextFile, confirmOverwrite: async () => 'reload' as const, confirmSave: async () => 'save' as const }
    return { ...(await onDisk(ids, main, dirty)), writeTextFile }
  }

  it('takes the text of the file over the changes and saves nothing', async () => {
    const { app, change, text, tab, writeTextFile } = await reloading(['a'])
    app.editor.type('a', 'select 1 -- mine')
    change('a', 'select 2')
    await app.command('saveFile')
    expect(writeTextFile).toHaveBeenCalledTimes(1)
    expect(app.editor.handle.replaceText).toHaveBeenCalledWith('a', 'select 2', true)
    expect(text('a')).toBe('select 2')
    expect(tab('a')).toMatchObject({ dirty: false, file: { stamp: { mtimeMs: 2 } } })
    expect(app.notice()).toMatchObject({
      text: 'Reloaded "a.sql" from disk. Undo brings your changes back.',
      error: false
    })
  })

  it('shows a window the editor has not shown first, as only what it has shown can be undone, and does not close it', async () => {
    const { app, change, text, tab } = await reloading(['a', 'behind'], ['behind'])
    change('behind', 'select 2')
    const close = new MouseEvent('auxclick', { bubbles: true, button: 1 })
    app.one('[data-tab-id="behind"]').parentElement!.dispatchEvent(close)
    await vi.waitFor(() => expect(text('behind')).toBe('select 2'))
    await settle()
    expect(app.active()).toBe('behind')
    expect(tab('behind')).toBeDefined()
  })

  it('says why, and keeps the changes, when the file cannot be read', async () => {
    const { app, files, text } = await reloading(['a'])
    app.editor.type('a', 'select 1 -- mine')
    files.delete(pathOf('a'))
    await app.command('saveFile')
    expect(app.notice()?.text).toBe('Could not reload "a.sql": ENOENT: no such file or directory')
    expect(text('a')).toBe('select 1 -- mine')
  })

  it('is not followed by a notice of the same change when the user cancels instead', async () => {
    const { app, change } = await onDisk(['a'], { writeTextFile: async () => ({ written: false }) })
    app.editor.type('a', 'select 1 -- mine')
    change('a', 'select 2')
    await app.command('saveFile')
    await app.comeBack()
    expect(app.notice()).toBeNull()
  })
})
