/** Opening and saving .sql files in the real app. The native dialogs are replaced by stubs. */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { answersIn, closeAndRemove, closeForRelaunch, END_OF_SCRIPT, launchApp, succeeded } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const file = (name: string): string => join(dir, name)
const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tabTitles = (): Promise<string[]> => page.locator('.doc-tabs [role="tab"]').allInnerTexts()
const activeTitle = (): Promise<string> => page.locator('.doc-tabs [role="tab"][aria-selected="true"]').innerText()
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')

async function launch(): Promise<void> {
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await status('DuckDB v')
}

/** The next Open dialog "picks" these files; the next Save As dialog, the first of them. */
async function pick(...paths: string[]): Promise<void> {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: filePaths[0] })
  }, paths)
}

/** The "Save changes?" question is answered with this button: 0 Save, 1 Don't Save, 2 Cancel. */
async function answer(button: number): Promise<void> {
  await app.evaluate(({ dialog }, response) => {
    const asked = globalThis as { asked?: number }
    asked.asked = 0
    dialog.showMessageBox = (async () => {
      asked.asked = (asked.asked ?? 0) + 1
      return { response, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  }, button)
}

const asked = (): Promise<number> => app.evaluate(() => (globalThis as { asked?: number }).asked ?? 0)

async function type(text: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press(END_OF_SCRIPT)
  await page.keyboard.insertText(text)
}

/**
 * Waits until the text kept for the next launch (written shortly after each
 * edit) of the query window in front has `text` in it.
 */
async function expectKept(text: string): Promise<void> {
  await page.waitForFunction((wanted) => {
    const saved = JSON.parse(localStorage.getItem('queryworkshop.tabs') ?? '{}') as { activeId?: string }
    return localStorage.getItem(`queryworkshop.sql.${saved.activeId}`)?.includes(wanted) === true
  }, text)
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-scripts-'))
  writeFileSync(file('report.sql'), 'select 1 as one;\n')
  await launch()
})

afterAll(() => closeAndRemove(app, userData, dir))

describe('script files', () => {
  it('opens a .sql file in a query window named after it, with Ctrl+O', async () => {
    await pick(file('report.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('report.sql')
    await expect.poll(editorText).toContain('select 1 as one;')
    expect(await tabTitles()).toEqual(['SQLQuery1.sql', 'report.sql'])
    await page.keyboard.press('F5')
    await succeeded(page)
    expect(await page.locator('.grid-hcell').allInnerTexts()).toEqual(['one'])
  })

  it('goes to the window a file is already open in rather than opening it twice', async () => {
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'SQLQuery1.sql' }).click()
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('report.sql')
    expect(await tabTitles()).toHaveLength(2)
    // The editor follows the tab a moment later, and the next test types in it.
    await expect.poll(editorText).toContain('select 1 as one;')
  })

  it('marks the window when the text differs from the file, and unmarks it on undo', async () => {
    await type('x')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(activeTitle).toBe('report.sql')
  })

  it('saves to the file with Ctrl+S', async () => {
    await type('select 2 as two;')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await status('Saved ')
    await expect.poll(activeTitle).toBe('report.sql')
    expect(readFileSync(file('report.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')
  })

  it('goes back to the text as it was saved with one Undo of what was typed since', async () => {
    // Typed in one go before and after the save, without which it would all be one step.
    await type('')
    await page.keyboard.type('--abc')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('report.sql')
    await page.keyboard.type('x')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(activeTitle).toBe('report.sql')
    await expect.poll(editorText).toMatch(/select 2 as two;--abc$/)
    // The next goes back to the save before that, which is as the next test knows the file.
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(activeTitle).toBe('report.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('report.sql')
    expect(readFileSync(file('report.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')
  })

  it('saves under a new name with Ctrl+Shift+S and carries on in that file', async () => {
    await pick(file('copy.sql'))
    await page.keyboard.press('ControlOrMeta+Shift+S')
    await expect.poll(activeTitle).toBe('copy.sql')
    expect(readFileSync(file('copy.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')
    await type('\n-- later')
    await expect.poll(activeTitle).toBe('copy.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    // The mark goes once the save is over, which is after the file has its text.
    await expect.poll(activeTitle).toBe('copy.sql')
    expect(readFileSync(file('copy.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;\n-- later')
    expect(readFileSync(file('report.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')
  })

  it('will not save one window over the file another window is on', async () => {
    await pick(file('report.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('report.sql')
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'copy.sql' }).click()
    await page.keyboard.press('ControlOrMeta+Shift+S')
    await status('is open in another query window')
    expect(await activeTitle()).toBe('copy.sql')
    expect(readFileSync(file('report.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;')
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'report.sql' }).click()
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).toEqual(['SQLQuery1.sql', 'copy.sql'])
  })

  it('opens a large script', async () => {
    const big = '-- ' + 'x'.repeat(99) + '\n'
    writeFileSync(file('big.sql'), big.repeat(130_000) + 'select 7 as seven;\n')
    await pick(file('big.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('big.sql')
    // The tab is there before the editor has the script, and the key is for the script.
    await expect.poll(editorText).toContain('x'.repeat(99))
    await page.keyboard.press(END_OF_SCRIPT)
    await expect.poll(editorText).toContain('select 7 as seven;')
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).toEqual(['SQLQuery1.sql', 'copy.sql'])
  })

  it('asks for a file the first time a new query is saved', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await type('select 3;')
    await pick(file('fresh.sql'))
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('fresh.sql')
    expect(readFileSync(file('fresh.sql'), 'utf8')).toBe('select 3;')
  })

  it('says so when the file cannot be written, and keeps the window marked', async () => {
    await type(' -- x')
    await pick(join(dir, 'no-such-folder', 'a.sql'))
    await page.keyboard.press('ControlOrMeta+Shift+S')
    await status('Could not save')
    expect(await activeTitle()).toBe('fresh.sql*')
  })

  it('asks before closing a window with unsaved changes, and Cancel keeps it', async () => {
    await answer(2)
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(asked).toBe(1)
    // A second question can only come once the first answer has been dealt with.
    await expect
      .poll(async () => {
        await page.keyboard.press('ControlOrMeta+F4')
        return asked()
      })
      .toBeGreaterThan(1)
    await answersIn(page)
    expect(await activeTitle()).toBe('fresh.sql*')
    expect(await tabTitles()).toHaveLength(3)
  })

  it("closes without saving on Don't Save", async () => {
    await answer(1)
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(async () => (await tabTitles()).some((title) => title.startsWith('fresh.sql'))).toBe(false)
    expect(await tabTitles()).toHaveLength(2)
    expect(readFileSync(file('fresh.sql'), 'utf8')).toBe('select 3;')
  })

  it('saves and closes on Save, and does not ask when there is nothing to save', async () => {
    await page.locator('.doc-tabs [role="tab"]', { hasText: 'copy.sql' }).click()
    await type('\n-- last')
    await expect.poll(activeTitle).toBe('copy.sql*')
    await answer(0)
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(async () => (await tabTitles()).some((title) => title.startsWith('copy.sql'))).toBe(false)
    expect(readFileSync(file('copy.sql'), 'utf8')).toBe('select 1 as one;\nselect 2 as two;\n-- later\n-- last')

    await pick(file('report.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('report.sql')
    await answer(2)
    await page.keyboard.press('ControlOrMeta+F4')
    await expect.poll(tabTitles).not.toContain('report.sql')
    expect(await asked()).toBe(0)
  })

  it('keeps a file in the encoding and line endings it came in', async () => {
    const original = Buffer.from('\uFEFFselect \'åäö\' as name;\r\nselect 2;\r\n', 'utf16le')
    writeFileSync(file('old.sql'), original)
    await pick(file('old.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('old.sql')
    await expect.poll(editorText).toContain('åäö')
    await type('-- end')
    await expect.poll(activeTitle).toBe('old.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('old.sql')
    const saved = readFileSync(file('old.sql'))
    expect(saved.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
    expect(saved.toString('utf16le')).toBe('\uFEFFselect \'åäö\' as name;\r\nselect 2;\r\n-- end')
  })

  it('saves a file that mixes line endings with the kind most of its lines have', async () => {
    const cases: [name: string, original: string, saved: string][] = [
      ['mostly-crlf.sql', 'select 1;\r\nselect 2;\r\nselect 3;\nselect 4;\r\n', 'select 1;\r\nselect 2;\r\nselect 3;\r\nselect 4;\r\n-- end'],
      ['mostly-lf.sql', 'select 1;\nselect 2;\nselect 3;\r\nselect 4;\n', 'select 1;\nselect 2;\nselect 3;\nselect 4;\n-- end'],
      // A CR on its own is a line ending too, and counts as its own kind.
      ['mostly-lf-some-cr.sql', 'select 1;\nselect 2;\nselect 3;\rselect 4;\n', 'select 1;\nselect 2;\nselect 3;\nselect 4;\n-- end'],
      ['mostly-cr.sql', 'select 1;\rselect 2;\rselect 3;\nselect 4;\r', 'select 1;\rselect 2;\rselect 3;\rselect 4;\r-- end']
    ]
    for (const [name, original, saved] of cases) {
      writeFileSync(file(name), original)
      await pick(file(name))
      await page.keyboard.press('ControlOrMeta+O')
      await expect.poll(activeTitle).toBe(name)
      await expect.poll(editorText).toContain('select 1;')
      await type('-- end')
      await expect.poll(activeTitle).toBe(`${name}*`)
      await page.keyboard.press('ControlOrMeta+S')
      await expect.poll(activeTitle).toBe(name)
      expect(readFileSync(file(name), 'utf8'), name).toBe(saved)
      await page.keyboard.press('ControlOrMeta+F4')
      await expect.poll(tabTitles).not.toContain(name)
    }
  })

  it('keeps the line endings and the encoding of a file whose lines all end the same way', async () => {
    const text = (eol: string): string => `select 'åäö €' as name;${eol}select 2;${eol}`
    const utf16be = (value: string): Buffer => Buffer.from(`\uFEFF${value}`, 'utf16le').swap16()
    const cases: [name: string, original: Buffer, saved: Buffer][] = [
      ['crlf.sql', Buffer.from(text('\r\n'), 'utf8'), Buffer.from(`${text('\r\n')}-- end\r\n`, 'utf8')],
      ['lf.sql', Buffer.from(text('\n'), 'utf8'), Buffer.from(`${text('\n')}-- end\n`, 'utf8')],
      // As the Mac programs of old wrote them.
      ['cr.sql', Buffer.from(text('\r'), 'utf8'), Buffer.from(`${text('\r')}-- end\r`, 'utf8')],
      ['marked.sql', Buffer.from(`\uFEFF${text('\n')}`, 'utf8'), Buffer.from(`\uFEFF${text('\n')}-- end\n`, 'utf8')],
      ['utf16be.sql', utf16be(text('\r\n')), utf16be(`${text('\r\n')}-- end\r\n`)]
    ]
    for (const [name, original, saved] of cases) {
      writeFileSync(file(name), original)
      await pick(file(name))
      await page.keyboard.press('ControlOrMeta+O')
      await expect.poll(activeTitle).toBe(name)
      await expect.poll(editorText).toContain('åäö €')
      // A line of its own, so that the line break the editor adds is written out as well.
      await type('-- end')
      await page.keyboard.press('Enter')
      await expect.poll(activeTitle).toBe(`${name}*`)
      await page.keyboard.press('ControlOrMeta+S')
      await expect.poll(activeTitle).toBe(name)
      expect(readFileSync(file(name)).toString('hex'), name).toBe(saved.toString('hex'))
      await page.keyboard.press('ControlOrMeta+F4')
      await expect.poll(tabTitles).not.toContain(name)
    }
  })

  it('reports a file that is not text, and opens the others picked with it', async () => {
    writeFileSync(file('binary.sql'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x01]))
    writeFileSync(file('second.sql'), 'select 22;')
    await pick(file('binary.sql'), file('second.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await status('Could not open "binary.sql"')
    expect(await activeTitle()).toBe('second.sql')
    expect((await tabTitles()).some((title) => title.startsWith('binary'))).toBe(false)
    await expect.poll(editorText).toContain('select 22;')
  })

  it('comes back after a restart with its file, its unsaved text and its mark', async () => {
    await type('\n-- unsaved')
    await expect.poll(activeTitle).toBe('second.sql*')
    // Typed text is kept after a short delay; this is that, not what closing does.
    await expectKept('-- unsaved')
    await closeForRelaunch(app)
    await launch()
    await expect.poll(activeTitle).toBe('second.sql*')
    await expect.poll(editorText).toContain('-- unsaved')
    expect(readFileSync(file('second.sql'), 'utf8')).toBe('select 22;')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('second.sql')
    // A file with no line break in it gets the platform's own.
    expect(readFileSync(file('second.sql'), 'utf8')).toMatch(/^select 22;\r?\n-- unsaved$/)
    expect(existsSync(file('fresh.sql'))).toBe(true)
  })

  it('asks before saving over a file another program has changed, and Cancel leaves the file alone', async () => {
    writeFileSync(file('shared.sql'), 'select 5;\n')
    await pick(file('shared.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('shared.sql')
    await expect.poll(editorText).toContain('select 5;')
    await type('-- mine')
    await expect.poll(activeTitle).toBe('shared.sql*')
    // Another program saves the file while it is open here. Only once the window has changes: without them it would
    // take the new text if the app got the keyboard just now, as it can a while after it has started.
    writeFileSync(file('shared.sql'), 'select 5; -- theirs\n')

    // 2 is Cancel, and 1 is Reload from Disk.
    await answer(2)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(asked).toBe(1)
    await answersIn(page)
    expect(readFileSync(file('shared.sql'), 'utf8')).toBe('select 5; -- theirs\n')
    expect(await activeTitle()).toBe('shared.sql*')

    // 0 is Overwrite.
    await answer(0)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(() => readFileSync(file('shared.sql'), 'utf8')).toBe('select 5;\n-- mine')
    await expect.poll(activeTitle).toBe('shared.sql')
    expect(await asked()).toBe(1)

    // The file is now as this window left it, so the next save does not ask.
    await answer(2)
    await type('\n-- more')
    await expect.poll(activeTitle).toBe('shared.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('shared.sql')
    expect(readFileSync(file('shared.sql'), 'utf8')).toBe('select 5;\n-- mine\n-- more')
    expect(await asked()).toBe(0)
  })

  it('shows a file as it is now after a restart, when its window had no changes of its own', async () => {
    await expect.poll(activeTitle).toBe('shared.sql')
    await expectKept('-- more')
    await closeForRelaunch(app)
    writeFileSync(file('shared.sql'), 'select 77 as theirs;\n')
    await launch()
    await expect.poll(editorText).toContain('select 77 as theirs;')
    expect(await activeTitle()).toBe('shared.sql')
    expect(await editorText()).not.toContain('-- mine')

    // What is shown is what the file holds, so saving a change to it does not ask.
    await answer(2)
    await type('-- after')
    await expect.poll(activeTitle).toBe('shared.sql*')
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('shared.sql')
    expect(readFileSync(file('shared.sql'), 'utf8')).toBe('select 77 as theirs;\n-- after')
    expect(await asked()).toBe(0)
  })

  it('keeps unsaved changes after a restart although the file changed, and asks when they are saved', async () => {
    await type('\n-- unsaved')
    await expect.poll(activeTitle).toBe('shared.sql*')
    await expectKept('-- unsaved')
    await closeForRelaunch(app)
    writeFileSync(file('shared.sql'), 'select 88 as theirs;\n')
    await launch()
    await expect.poll(activeTitle).toBe('shared.sql*')
    await expect.poll(editorText).toContain('-- unsaved')
    expect(await editorText()).not.toContain('select 88')

    await answer(2)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(asked).toBe(1)
    await answersIn(page)
    expect(readFileSync(file('shared.sql'), 'utf8')).toBe('select 88 as theirs;\n')
    expect(await activeTitle()).toBe('shared.sql*')
  })

  it('brings back a query that was never saved to a file, with what was typed just before closing', async () => {
    const before = await tabTitles()
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(tabTitles).toHaveLength(before.length + 1)
    const title = await activeTitle()
    expect(title).toMatch(/^SQLQuery\d+\.sql$/)
    await type('select 41 as kept;')
    // Closed at once, without waiting for the delay: the text is kept on the way out.
    await closeForRelaunch(app)
    await launch()
    await expect.poll(activeTitle).toBe(title)
    await expect.poll(editorText).toContain('select 41 as kept;')
    expect(await tabTitles()).toHaveLength(before.length + 1)
    // It is still a query without a file: saving it asks where to.
    await pick(file('kept.sql'))
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(activeTitle).toBe('kept.sql')
    expect(readFileSync(file('kept.sql'), 'utf8')).toBe('select 41 as kept;')
  })

  it('comes back after a restart where the cursor and the view were, in the window in front and in one not shown since', async () => {
    const place = (): Promise<string> => page.locator('.status-item.is-place').innerText()
    const tab = (name: string) => page.locator('.doc-tabs [role="tab"]', { hasText: name })
    /** The lines in view, by their numbers in the margin. */
    const topLine = async (): Promise<number> => Math.min(...(await page.locator('.margin-view-overlays .line-numbers').allInnerTexts()).map(Number))
    const lines = (count: number): string => Array.from({ length: count }, (_each, at) => `select ${at + 1};`).join('\n')
    writeFileSync(file('long.sql'), lines(300))
    writeFileSync(file('other.sql'), lines(200))
    const tops: Record<string, number> = {}
    for (const [name, line] of [['long.sql', '250:3'], ['other.sql', '120:5']] as const) {
      await pick(file(name))
      await page.keyboard.press('ControlOrMeta+O')
      await expect.poll(activeTitle).toBe(name)
      await expect.poll(editorText).toContain('select 1;')
      await page.keyboard.press('Control+G')
      await page.locator('.quick-input-widget input').waitFor()
      await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.quick-input-widget') != null)).toBe(true)
      await page.keyboard.type(line)
      await page.keyboard.press('Enter')
      await expect.poll(place).toBe(`Ln ${line.replace(':', ', Col ')}`)
      await expect.poll(topLine).toBeGreaterThan(50)
      tops[name] = await topLine()
    }
    await closeForRelaunch(app)
    // With two lines more at its start, the place is where its text now is.
    writeFileSync(file('long.sql'), `-- new\n-- new\n${lines(300)}`)
    await launch()
    await expect.poll(activeTitle).toBe('other.sql')
    await expect.poll(place).toBe('Ln 120, Col 5')
    await expect.poll(topLine).toBe(tops['other.sql'])
    await tab('long.sql').click()
    await expect.poll(place).toBe('Ln 252, Col 3')
    await expect.poll(topLine).toBe(tops['long.sql'] + 2)
    for (const name of ['long.sql', 'other.sql']) {
      await tab(name).click()
      await expect.poll(activeTitle).toBe(name)
      await page.keyboard.press('ControlOrMeta+F4')
      await expect.poll(tabTitles).not.toContain(name)
    }
    await tab('kept.sql').click()
    await expect.poll(activeTitle).toBe('kept.sql')
  })

  it('keeps its text when its file is found empty after a restart, says so, and asks when it is saved', async () => {
    await expect.poll(activeTitle).toBe('kept.sql')
    await closeForRelaunch(app)
    // As a program that writes the file again leaves it for a moment.
    writeFileSync(file('kept.sql'), '')
    await launch()
    await status('"kept.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep.')
    await expect.poll(editorText).toContain('select 41 as kept;')
    // The file has nothing any more, so that the window has the only copy.
    await expect.poll(activeTitle).toBe('kept.sql*')

    // 2 is Cancel.
    await answer(2)
    await page.keyboard.press('ControlOrMeta+S')
    await expect.poll(asked).toBe(1)
    await answersIn(page)
    expect(readFileSync(file('kept.sql'), 'utf8')).toBe('')
    await expect.poll(editorText).toContain('select 41 as kept;')
  })

  it('says beside a file found empty after a restart that another one is not UTF-8', async () => {
    writeFileSync(file('latin.sql'), 'select 1;\n')
    await pick(file('latin.sql'))
    await page.keyboard.press('ControlOrMeta+O')
    await expect.poll(activeTitle).toBe('latin.sql')
    await expectKept('select 1;')
    await closeForRelaunch(app)
    writeFileSync(file('latin.sql'), Buffer.from("select 'caf\u00e9';\n", 'latin1'))
    writeFileSync(file('kept.sql'), '')
    await launch()
    await expect.poll(editorText).toContain("select 'café';")
    await status(
      '"kept.sql" was emptied outside Query Workshop. Its query window keeps the text as unsaved changes. Saving asks which text to keep. ' +
        '"latin.sql" is not UTF-8. It was read as Windows-1252 and will be saved as UTF-8.'
    )
  })
})

describe('a part of a script', () => {
  const script = '-- one\n-- two\nselect 1 as a;\nGO\nselect from from;'
  /** Puts the script in the editor and selects it from its third line on. */
  const selectPart = async (): Promise<void> => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Delete')
    await page.keyboard.insertText(script)
    for (let line = 0; line < 2; line++) await page.keyboard.press('Shift+ArrowUp')
    await page.keyboard.press('Shift+Home')
  }

  it('is run and formatted with the line numbers of the script in what is said of it', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    await selectPart()
    await page.keyboard.press('F5')
    await status('Query completed with errors.')
    expect(await page.getByTestId('messages').innerText()).toContain('LINE 5: select from from')
    await page.locator('.monaco-editor').first().click()
    await selectPart()
    await page.keyboard.press('Shift+Alt+F')
    await status('formatted: line 5: syntax error')
  })
})

describe('the engine stopping', () => {
  it('is said in a query window that had a transaction open, also when another is showing', async () => {
    await page.keyboard.press('ControlOrMeta+N')
    const title = await activeTitle()
    await type('begin; create table lost(a integer);')
    await page.keyboard.press('F5')
    await succeeded(page)
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(activeTitle).not.toBe(title)
    await app.evaluate(({ app }) => {
      process.kill(app.getAppMetrics().find((metric) => metric.name === 'Query Workshop Engine')!.pid)
    })
    await page.getByTestId('messages').filter({ hasText: /The database engine stopped unexpectedly \(.+\)\. Run a query/ }).waitFor()
    expect(await page.getByTestId('messages').innerText()).not.toContain('transaction')
    await page.locator('.doc-tabs [role="tab"]', { hasText: title }).click()
    await page.getByTestId('messages').filter({ hasText: 'The transaction that was open in this query window was rolled back.' }).waitFor()
    // It goes on with a new engine.
    await page.keyboard.press('ControlOrMeta+N')
    await type('select 1 as again')
    await page.keyboard.press('F5')
    await succeeded(page)
  })
})
