/** What becomes of the text in the real editor: what it leaves in a script, what counts as saved, and what is kept. */
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { END_OF_SCRIPT, closeAndRemove, launchApp } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string
let dir: string

const status = (text: string | RegExp): Promise<void> => page.locator('.status-bar', { hasText: text }).waitFor()
const tab = (title: string) => page.locator('.doc-tab', { hasText: title })
const editorText = async (): Promise<string> =>
  (await page.locator('.monaco-editor .view-lines').first().innerText()).replaceAll('\u00a0', ' ')
const changed = (title: string): Promise<boolean> => tab(title).locator('.doc-tab-changed').isVisible()

async function open(name: string, text: string): Promise<string> {
  const path = join(dir, name)
  writeFileSync(path, text)
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, path)
  await page.keyboard.press('ControlOrMeta+O')
  await tab(name).waitFor()
  // The tab is there before the editor shows its text. Only the start of it: the editor may draw some characters as others.
  await expect.poll(editorText).toContain(text.slice(0, 8))
  await page.locator('.monaco-editor').first().click()
  return path
}

beforeAll(async () => {
  userData = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-')))
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-text-')))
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

describe('the line and paragraph separators in a script', () => {
  it('are kept as characters, without an offer to remove them', async () => {
    const asked: string[] = []
    const answer = (dialog: { message(): string; dismiss(): Promise<void> }): void => {
      asked.push(dialog.message())
      void dialog.dismiss()
    }
    page.on('dialog', answer)
    const path = await open('separators.sql', "select 'one\u2028two\u2029three'")
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.insertText(' as kept')
    await page.keyboard.press('ControlOrMeta+S')
    await status('Saved ')
    page.off('dialog', answer)
    expect(asked).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe("select 'one\u2028two\u2029three' as kept")
  })
})

describe('text that there was no room to keep for the next launch', () => {
  /** Whether a text is among what is kept. */
  const isKept = (text: string): Promise<boolean> =>
    page.evaluate((wanted) => Object.values({ ...localStorage }).includes(wanted), text)
  /** Uses up all the room there is, or gives it back. */
  const fill = (): Promise<void> =>
    page.evaluate(() => {
      let count = 0
      for (let size = 1_000_000; size >= 1; size = Math.floor(size / 10)) {
        for (;;) {
          try {
            localStorage.setItem(`filler${count}`, 'x'.repeat(size))
            count++
          } catch {
            break
          }
        }
      }
    })
  const empty = (): Promise<void> =>
    page.evaluate(() => {
      for (const key of Object.keys({ ...localStorage })) if (key.startsWith('filler')) localStorage.removeItem(key)
    })
  /** A new query window with a text there is no room for. */
  const crowdedOut = async (text: string): Promise<void> => {
    await page.keyboard.press('ControlOrMeta+N')
    await page.locator('.monaco-editor').first().click()
    await fill()
    await page.keyboard.insertText(text)
    await status('There is too much query text to keep between sessions.')
    await empty()
    expect(await isKept(text)).toBe(false)
  }

  it('is tried again as another window is saved, which keeps what was typed in all of them', async () => {
    const text = `-- ${'first '.repeat(200)}`
    await crowdedOut(text)
    await tab('separators.sql').locator('.doc-tab-title').click()
    await page.keyboard.press('ControlOrMeta+S')
    await status('Saved ')
    await expect.poll(() => isKept(text)).toBe(true)
  })

  it('is tried again as another window is closed', async () => {
    const text = `-- ${'second '.repeat(200)}`
    await crowdedOut(text)
    await tab('separators.sql').locator('.doc-tab-close').click()
    await expect.poll(() => isKept(text)).toBe(true)
  })
})

describe('a script whose file a failed save left incomplete', () => {
  /** Undoes all that was typed, which can be more than one step. */
  const undoAll = async (): Promise<void> => {
    for (let step = 0; step < 5; step++) await page.keyboard.press('ControlOrMeta+Z')
  }

  it('stays changed whatever is undone, until it is saved', async () => {
    await open('incomplete.sql', 'select 1')
    // What the main process answers when a write failed part-way and could not be put right.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('file:write')
      ipcMain.handle('file:write', () => ({ written: false, incomplete: 'EIO: the disk is gone', stamp: { mtimeMs: 1, size: 3 } }))
    })
    expect(await changed('incomplete.sql')).toBe(false)
    await page.keyboard.press(END_OF_SCRIPT)
    await page.keyboard.insertText(' as one')
    await expect.poll(() => changed('incomplete.sql')).toBe(true)
    // Undone, it is as it was opened, and needs no save.
    await undoAll()
    await expect.poll(() => changed('incomplete.sql')).toBe(false)
    await page.keyboard.press('ControlOrMeta+S')
    await status('the file on disk may now be incomplete')
    expect(await changed('incomplete.sql')).toBe(true)
    // Typed in and undone again: neither its text as it was opened nor as it was to be saved is in the file.
    await page.keyboard.insertText(' as two')
    await expect.poll(editorText).toBe('select 1 as two')
    await undoAll()
    await expect.poll(editorText).toBe('select 1')
    // The tab is drawn apart from the text, and nothing tells that its mark has stayed.
    await page.waitForTimeout(300)
    expect(await changed('incomplete.sql')).toBe(true)

    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('file:write')
      ipcMain.handle('file:write', () => ({ written: true, stamp: { mtimeMs: 2, size: 8 } }))
    })
    await page.keyboard.press('ControlOrMeta+S')
    await status('Saved ')
    expect(await changed('incomplete.sql')).toBe(false)
  })
})
