/**
 * What the real app does when DuckDB cannot go on: a database whose .wal file does not fit it, opened at the launch and by a
 * script, a query that does not stop when it is cancelled, and more results than there is memory for.
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RESULT_MEMORY_VARIABLE } from '../../src/shared/protocol'
import { bytesOf, makeStaleWal } from '../helpers/staleWal'
import { chooseFrom, closeAndRemove, closeApp, closeForRelaunch, inPage, openApp, replaceScript, runScript } from './app'

const quoted = (path: string): string => `'${path.replaceAll('\\', '/')}'`
const slow = { timeout: 45_000 }

let app: ElectronApplication | undefined
let page: Page
let userData: string
let work: string
let shop: string
const { status, cells } = inPage(() => page)
const messages = async (): Promise<string> => {
  await page.getByRole('tab', { name: 'Messages' }).click()
  return page.getByTestId('messages').innerText()
}
const inExplorer = (name: string) => page.locator('.tree-row', { hasText: name })
/** What the status bar says of a transaction, which none of these leave open. */
const transactions = (): Promise<number> => page.locator('.status-item.is-transaction').count()

beforeAll(() => {
  userData = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-'))
  work = mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-work-'))
  shop = join(work, 'shop.duckdb')
  // Little enough for a few thousand rows to be too much.
  process.env[RESULT_MEMORY_VARIABLE] = String(3 * 1024 ** 2)
})
afterAll(async () => {
  delete process.env[RESULT_MEMORY_VARIABLE]
  await closeAndRemove(app, userData, work)
})

describe('a database whose .wal file is of another copy of it', () => {
  it('does not keep the app from opening the others at the next launch', async () => {
    ;({ app, page } = await openApp(userData))
    await runScript(page, `attach ${quoted(shop)} as shop; attach ${quoted(join(work, 'healthy.duckdb'))} as healthy; create table healthy.t as select 7 as a`)
    await inExplorer('healthy').first().waitFor()
    await closeForRelaunch(app)
    rmSync(shop)
    mkdirSync(join(work, 'made'))
    const made = join(work, 'made', 'shop.duckdb')
    await makeStaleWal(made)
    for (const end of ['', '.wal']) renameSync(made + end, shop + end)
    const before = bytesOf(shop)

    ;({ app, page } = await openApp(userData))
    await inExplorer('healthy').first().waitFor()
    await inExplorer('not available').first().waitFor()
    await runScript(page, 'select a from healthy.t')
    await expect.poll(cells).toEqual(['7'])
    expect(bytesOf(shop)).toEqual(before)
  })

  it('stops the engine when a script opens it, says so once, and the next query has all else back', async () => {
    await runScript(page, `attach ${quoted(shop)} as again`, 'The database engine stopped. See Messages.')
    const said = await messages()
    expect(said).toContain('Failure while replaying WAL file')
    expect(said.match(/DuckDB met an error after which it runs nothing more/g)).toHaveLength(1)
    expect(await transactions()).toBe(0)
    // The engine tries the one that cannot be opened again, and the page says so once more.
    await runScript(page, 'select a + 1 from healthy.t', 'Could not reopen "shop"')
    await expect.poll(cells).toEqual(['8'])
    expect(await transactions()).toBe(0)
    await chooseFrom(page, inExplorer('not available').first(), 'Forget')
    await inExplorer('not available').waitFor({ state: 'detached' })
  })
})

describe('a query that does not stop when it is cancelled', () => {
  it('can be ended by restarting the engine, which is asked about first, with the databases opened again', async () => {
    await runScript(page, 'create table scratch as select 1 as a')
    // Stands for the places in DuckDB that do not look whether they are to stop: the engine is not told.
    await page.evaluate(() => {
      const real = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, ...rest: unknown[]) {
        if ((message as { type?: unknown } | null)?.type !== 'cancel') Reflect.apply(real, this, [message, ...rest])
      } as typeof real
    })
    await app!.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async (_window: unknown, box: { message: string; detail: string }) => {
        ;(globalThis as { asked?: string }).asked = `${box.message}\n${box.detail}`
        return { response: 0, checkboxChecked: false }
      }) as unknown as typeof dialog.showMessageBox
    })
    await replaceScript(page, 'select count(*) from range(10000000000000) t(i) where i % 7 = 3')
    await page.keyboard.press('F5')
    await status('Executing query…')
    await page.getByRole('button', { name: 'Cancel' }).click()
    await status('Cancelling query…')
    const offer = page.getByRole('button', { name: 'Restart Database Engine…' })
    await offer.waitFor(slow)
    await offer.focus()
    await page.keyboard.press('Enter')
    await status('The database engine was restarted. See Messages.')
    const asked = await app!.evaluate(() => (globalThis as { asked?: string }).asked)
    expect(asked).toContain('Restart the database engine?')
    expect(asked).toContain('Only in memory, and lost: scratch.')
    expect(await offer.count()).toBe(0)
    expect(await messages()).toContain('as you asked')
    // Opened again by itself, before anything is run.
    await inExplorer('healthy').first().waitFor()
    await runScript(page, 'select a + 2 from healthy.t')
    await expect.poll(cells).toEqual(['9'])
  })
})

describe('more results than there is memory for', () => {
  const texts = "select repeat('x', 1000) as x from range(2500)"

  it('are cut off with the reason, until another query window makes room, or the page is loaded again', async () => {
    const cutOff = page.locator('.result-cut-off')
    await runScript(page, texts)
    expect(await cutOff.count()).toBe(0)
    await page.keyboard.press('ControlOrMeta+N')
    await expect.poll(() => page.locator('.doc-tabs [role="tab"]').count()).toBe(2)
    await runScript(page, texts)
    expect(await cutOff.innerText()).toMatch(/^Cut off at the memory limit: only the first [\d,]+ rows are here, as the results in all query windows together/)
    expect(await page.locator('.status-item.is-rows').getAttribute('title')).toContain('cut off at the memory limit')
    await page.keyboard.press('Control+Shift+Tab')
    await runScript(page, 'select 1')
    await page.keyboard.press('Control+Tab')
    await runScript(page, texts)
    expect(await cutOff.count()).toBe(0)

    // The page that has the results is gone, and the engine is the same.
    await page.reload()
    await page.locator('.monaco-editor').first().waitFor()
    await status('DuckDB v')
    await runScript(page, texts)
    expect(await cutOff.count()).toBe(0)
  })

  it('leaves the app able to close by itself after all of this', async () => {
    expect(await closeApp(app)).toBe(true)
  })
})
