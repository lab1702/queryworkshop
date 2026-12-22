/** Scripts another program changes while they are open in the real app, and what Undo and the save question make of it. */
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { answersIn, closeAndRemove, END_OF_SCRIPT, START_OF_SCRIPT, launchApp, runToEnd } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const file = (name: string): string => join(dir, name)
const onDisk = (name: string): string => readFileSync(file(name), 'utf8')
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const statusText = (): Promise<string> => page.locator('.status-bar .status-text').innerText()
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')
/** What the window hears when the user comes back to it from another program. */
const comeBack = (): Promise<void> => page.evaluate(() => void window.dispatchEvent(new Event('focus')))

async function open(name: string): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, file(name))
  await page.keyboard.press('ControlOrMeta+O')
}

/** The question whether to save over a changed file is answered with this button: 0 Overwrite, 1 Reload from Disk, 2 Cancel. */
async function answer(button: number): Promise<void> {
  await app.evaluate(({ dialog }, response) => {
    dialog.showMessageBox = (async () => ({ response, checkboxChecked: false })) as typeof dialog.showMessageBox
  }, button)
}

async function type(text: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press(END_OF_SCRIPT)
  await page.keyboard.insertText(text)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-disk-')))
  writeFileSync(file('ours.sql'), 'select 1;\nselect 2;\n')
  writeFileSync(file('other.sql'), 'select 7;\n')
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('a script another program changes while it is open', () => {
  it('is shown as it is on disk once the user comes back, which Undo takes back', async () => {
    await open('ours.sql')
    await expect.poll(activeTitle).toBe('ours.sql')
    await expect.poll(editorText).toContain('select 2;')
    writeFileSync(file('ours.sql'), 'select 1;\nselect 22 as theirs;\n')
    await comeBack()
    await expect.poll(editorText).toContain('select 22 as theirs;')
    await status('Reloaded "ours.sql", which was changed outside Query Workshop.')
    expect(await activeTitle()).toBe('ours.sql')

    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(editorText).toContain('select 2;')
    await expect.poll(activeTitle).toBe('ours.sql*')
    await page.keyboard.press('ControlOrMeta+Shift+Z')
    await expect.poll(editorText).toContain('select 22 as theirs;')
    await expect.poll(activeTitle).toBe('ours.sql')
  })

  it('is left alone in a window with changes, which is said once', async () => {
    await type('-- mine')
    await expect.poll(activeTitle).toBe('ours.sql*')
    await expect.poll(editorText).toContain('-- mine')
    writeFileSync(file('ours.sql'), 'select 333 as theirs;\n')
    await comeBack()
    await status('"ours.sql" was changed outside Query Workshop. Its query window has unsaved changes and keeps them.')
    expect(await editorText()).toContain('-- mine')
    // The first thing done after coming back leaves the notice, as that may be the click that came back.
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(activeTitle).toBe('SQLQuery2.sql')
    expect(await statusText()).toContain('"ours.sql" was changed outside Query Workshop.')
    // The next takes it away, and coming back does not bring it again.
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(statusText).toBe('Connected.')
    await comeBack()
    // Opening the other file goes through the same looking at files, so by then the first is over.
    await open('other.sql')
    await expect.poll(activeTitle).toBe('other.sql')
    expect(await statusText()).toBe('Connected.')
  })

  it('is told of again when it is opened, and shown as it is on disk when the window has no changes', async () => {
    writeFileSync(file('other.sql'), 'select 77 as theirs;\n')
    await open('ours.sql')
    await status('"ours.sql" was changed outside Query Workshop.')
    await expect.poll(editorText).toContain('-- mine')
    await open('other.sql')
    await status('Reloaded "other.sql"')
    await expect.poll(editorText).toContain('select 77 as theirs;')
  })

  it('is taken from disk in answer to the save question, and nothing is saved until Undo brings the changes back', async () => {
    await open('ours.sql')
    await status('"ours.sql" was changed outside Query Workshop.')
    await answer(1)
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+S')
    await status('Reloaded "ours.sql" from disk. Undo brings your changes back.')
    await expect.poll(editorText).toContain('select 333 as theirs;')
    expect(await editorText()).not.toContain('-- mine')
    expect(await activeTitle()).toBe('ours.sql')
    expect(onDisk('ours.sql')).toBe('select 333 as theirs;\n')

    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(editorText).toContain('-- mine')
    await expect.poll(activeTitle).toBe('ours.sql*')
    // The user has seen what the file holds, so this save does not ask: Cancel would leave the file as it is.
    await answer(2)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(() => onDisk('ours.sql')).toContain('-- mine')
    await expect.poll(activeTitle).toBe('ours.sql')
  })
})

describe('a script whose file is deleted, moved or renamed while it is open', () => {
  /** What the save question said, each time it was asked. It is answered with `button`: 0 Save, 1 Don't Save, 2 Cancel. */
  async function questions(button: number): Promise<() => Promise<string[]>> {
    await app.evaluate(({ dialog }, response) => {
      const state = globalThis as { details?: string[] }
      state.details = []
      dialog.showMessageBox = (async (_window: unknown, { detail = '' }: { detail?: string }) => {
        state.details!.push(detail)
        return { response, checkboxChecked: false }
      }) as unknown as typeof dialog.showMessageBox
    }, button)
    return () => app.evaluate(() => (globalThis as { details?: string[] }).details ?? [])
  }

  it('has unsaved changes until the file is back', async () => {
    writeFileSync(file('moved.sql'), 'select 1234567;\n')
    await open('moved.sql')
    await expect.poll(activeTitle).toBe('moved.sql')
    await expect.poll(editorText).toContain('select 1234567;')
    renameSync(file('moved.sql'), file('elsewhere.sql'))
    await comeBack()
    await status('"moved.sql" was deleted, moved or renamed outside Query Workshop.')
    await expect.poll(activeTitle).toBe('moved.sql*')
    renameSync(file('elsewhere.sql'), file('moved.sql'))
    await comeBack()
    await expect.poll(activeTitle).toBe('moved.sql')
    // Nor does the status bar go on saying that the file is gone.
    await expect.poll(statusText).not.toContain('deleted, moved or renamed')
  })

  it('asks as it closes, though nobody has come back to the app since, and Save writes the file again', async () => {
    rmSync(file('moved.sql'))
    const asked = await questions(2)
    await page.getByTitle('Close moved.sql').click()
    await expect.poll(async () => (await asked()).length).toBe(1)
    expect((await asked())[0]).toContain('The file was deleted, moved or renamed outside Query Workshop.')
    await expect.poll(activeTitle).toBe('moved.sql*')

    await questions(0)
    await page.locator('.doc-tab', { hasText: 'moved.sql' }).click({ button: 'middle' })
    await expect.poll(() => page.locator('.doc-tab', { hasText: 'moved.sql' }).count()).toBe(0)
    expect(existsSync(file('moved.sql'))).toBe(true)
    expect(onDisk('moved.sql')).toBe('select 1234567;\n')
  })

  it('asks as it closes also once another program has emptied the file, and does not when that has written it again', async () => {
    writeFileSync(file('emptied.sql'), 'select 7654321;\n')
    await open('emptied.sql')
    await expect.poll(activeTitle).toBe('emptied.sql')
    await expect.poll(editorText).toContain('select 7654321;')
    writeFileSync(file('emptied.sql'), '')
    const asked = await questions(2)
    await page.getByTitle('Close emptied.sql').click()
    await expect.poll(async () => (await asked()).length).toBe(1)
    expect((await asked())[0]).toContain('The file was emptied outside Query Workshop.')
    await expect.poll(activeTitle).toBe('emptied.sql*')

    // Nobody has to come back to the app for it.
    writeFileSync(file('emptied.sql'), 'select 55 as filled;\n')
    await expect.poll(editorText, { timeout: 40_000 }).toContain('select 55 as filled;')
    await expect.poll(activeTitle).toBe('emptied.sql')
    await page.getByTitle('Close emptied.sql').click()
    await expect.poll(() => page.locator('.doc-tab', { hasText: 'emptied.sql' }).count()).toBe(0)
    expect(await asked()).toHaveLength(1)
  })
})

describe('what Undo, F5 and Save do with a script reloaded because another program changed it', () => {
  /** The cells of the grids of the last run. */
  const cells = (): Promise<string[]> => page.locator('.grid-row .grid-cell').allInnerTexts()
  /** Counts the times the question whether to save over a changed file is asked, and answers it with `button`. */
  async function counted(button: number): Promise<() => Promise<number>> {
    await app.evaluate(({ dialog }, response) => {
      const asked = globalThis as { asked?: number }
      asked.asked = 0
      dialog.showMessageBox = (async () => {
        asked.asked!++
        return { response, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    }, button)
    return () => app.evaluate(() => (globalThis as { asked?: number }).asked ?? 0)
  }

  it('does not change the text selected under the user: F5 runs what was selected', async () => {
    writeFileSync(file('sel.sql'), 'select 1 as one;\nselect 2 as two;\n')
    await open('sel.sql')
    await expect.poll(activeTitle).toBe('sel.sql')
    // The tab is there before the editor shows its text, and the keys are for that text.
    await expect.poll(editorText).toContain('select 2 as two;')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    writeFileSync(file('sel.sql'), 'select 1 as one;\nselect 22 as theirs;\n')
    await comeBack()
    await status('"sel.sql" was changed outside Query Workshop. Its query window was not reloaded')
    expect(await editorText()).toContain('select 2 as two;')
    // To its end: F5 does nothing in a window whose run is not over, and its rows are there before it is.
    await runToEnd(page)
    await expect.poll(cells).toEqual(['2'])

    // Where the change is away from what is selected, the window is reloaded and the selection holds the same text.
    await page.keyboard.press(START_OF_SCRIPT)
    await page.keyboard.press('Shift+End')
    writeFileSync(file('sel.sql'), 'select 1 as one;\nselect 3 as three;\n')
    await comeBack()
    await expect.poll(editorText).toContain('select 3 as three;')
    await runToEnd(page)
    await expect.poll(cells).toEqual(['1'])
  })

  it('lets go of a selection over what changed when the user takes the file, and F5 then runs nothing unseen', async () => {
    writeFileSync(file('taken.sql'), 'select 1 as one;\nselect 2 as two;\n')
    await open('taken.sql')
    await expect.poll(activeTitle).toBe('taken.sql')
    await expect.poll(editorText).toContain('select 2 as two;')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    writeFileSync(file('taken.sql'), 'select 1 as one;\nselect 22 as theirs;\n')
    await comeBack()
    await status('"taken.sql" was changed outside Query Workshop. Its query window was not reloaded')
    await answer(1)
    await page.keyboard.press('ControlOrMeta+S')
    await status('Reloaded "taken.sql" from disk. Undo brings your changes back. The selection was let go')
    await expect.poll(editorText).toContain('select 22 as theirs;')
    // Not the line that took the place of the one selected, nor all of the script, which the user may not expect.
    await page.keyboard.press('F5')
    await status('Nothing was run: reloading the script let go of the selection')
    expect(await cells()).toEqual([])
    await runToEnd(page)
    await expect.poll(cells).toEqual(['1', '22'])

    // A selection made since runs as usual.
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await runToEnd(page)
    await expect.poll(cells).toEqual(['22'])
  })

  it('leaves the line of a failed format to go to, in its own query window', async () => {
    writeFileSync(file('format.sql'), 'select 1;\n')
    await open('format.sql')
    await expect.poll(activeTitle).toBe('format.sql')
    await expect.poll(editorText).toContain('select 1;')
    await type('select city,, email')
    await expect.poll(activeTitle).toBe('format.sql*')
    await page.getByRole('button', { name: 'Format' }).click()
    await status('Not formatted: line 2: syntax error at or near ","')
    writeFileSync(file('format.sql'), 'select 3 as theirs;\n')
    await comeBack()
    await status('"format.sql" was changed outside Query Workshop.')
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(activeTitle).toMatch(/^SQLQuery/)
    await type('select 1 as mine;\nselect 2 as also_mine')
    await expect.poll(editorText).toContain('also_mine')

    await page.locator('.status-text button').click()
    const detail = page.locator('.notice-detail-text')
    await detail.getByRole('link', { name: 'LINE 2' }).click()
    await detail.waitFor({ state: 'detached' })
    await expect.poll(activeTitle).toBe('format.sql*')
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.monaco-editor') != null)).toBe(true)
    await page.keyboard.insertText('HERE')
    await expect.poll(editorText).toContain('select city,HERE, email')
  })

  it('asks before saving over the other program once Undo has taken its text out', async () => {
    writeFileSync(file('undo.sql'), 'select 1;\n')
    await open('undo.sql')
    await expect.poll(activeTitle).toBe('undo.sql')
    await expect.poll(editorText).toContain('select 1;')
    await type('-- typed')
    await page.keyboard.press('ControlOrMeta+S')
    // The file has its text before the save is over. Changed before that, it is not looked at when the user comes back.
    await status(/^Saved .*undo\.sql/)
    expect(onDisk('undo.sql')).toBe('select 1;\n-- typed')
    await expect.poll(activeTitle).toBe('undo.sql')
    writeFileSync(file('undo.sql'), "select 1;\nselect 'much work by another';\n")
    await comeBack()
    await expect.poll(editorText).toContain('much work by another')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(editorText).toContain('-- typed')
    await expect.poll(activeTitle).toBe('undo.sql*')
    const asked = await counted(2)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(asked).toBe(1)
    await answersIn(page)
    expect(onDisk('undo.sql')).toBe("select 1;\nselect 'much work by another';\n")
  })

  it('takes back a reload that changed the line ends in one step of Undo', async () => {
    writeFileSync(file('ends.sql'), 'select 1;\r\nselect 2;\r\n')
    await open('ends.sql')
    await expect.poll(activeTitle).toBe('ends.sql')
    await expect.poll(editorText).toContain('select 2;')
    writeFileSync(file('ends.sql'), 'select 1;\nselect 22;\n')
    await comeBack()
    await expect.poll(editorText).toContain('select 22;')
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(editorText).not.toContain('select 22;')
    const asked = await counted(0)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(asked).toBe(1)
    await expect.poll(() => onDisk('ends.sql')).toBe('select 1;\r\nselect 2;\r\n')
  })
})
