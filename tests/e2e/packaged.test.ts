/**
 * The packaged app, as an installer puts it on disk. Runs only when
 * QUERYWRIGHT_PACKAGED names its executable: `npm run test:dist` does that
 * after building it.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { _electron as electron } from 'playwright-core'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const executablePath = process.env.QUERYWRIGHT_PACKAGED

describe.skipIf(!executablePath)('the packaged app', () => {
  let app: ElectronApplication
  let page: Page
  let userData: string

  async function run(sql: string): Promise<void> {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Delete')
    await page.keyboard.insertText(sql)
    await page.keyboard.press('F5')
    await page.locator('.status-bar', { hasText: 'Query executed successfully.' }).waitFor()
  }

  beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), 'querywright-e2e-'))
    app = await electron.launch({
      executablePath,
      env: { ...(process.env as Record<string, string>), QUERYWRIGHT_USER_DATA: userData }
    })
    page = await app.firstWindow()
  })

  afterAll(async () => {
    await app?.close()
    rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
  })

  it('is packaged, under its own name', async () => {
    expect(await app.evaluate(({ app }) => [app.isPackaged, app.name])).toEqual([true, 'Querywright'])
  })

  it('comes with its licences', async () => {
    const resources = await app.evaluate(() => process.resourcesPath)
    const names = [
      'LICENSE.txt',
      'licenses/monaco-editor.LICENSE.txt',
      'licenses/scheduler.LICENSE.txt',
      'licenses/dompurify.LICENSE.txt',
      'licenses/duckdb.LICENSE.txt',
      'icon.png'
    ]
    for (const name of names) {
      expect(existsSync(join(resources, name)), name).toBe(true)
    }
  })

  it('resolves relative paths in SQL against the home folder, not the folder the app is in', async () => {
    const name = `querywright-test-${process.pid}-${Date.now()}.csv`
    try {
      await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
      await run(`copy (select 1 as a) to '${name}'`)
      expect(existsSync(join(homedir(), name))).toBe(true)
      expect(existsSync(join(dirname(executablePath!), name))).toBe(false)
    } finally {
      rmSync(join(homedir(), name), { force: true })
      rmSync(join(dirname(executablePath!), name), { force: true })
    }
  })

  it('starts the engine and runs a query that reads and writes a file', async () => {
    await page.locator('.monaco-editor').first().waitFor()
    // The engine process and DuckDB's library both load from the packaged files.
    await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
    const file = join(userData, 'packaged.parquet').replaceAll('\\', '/')
    await run(`copy (select 42 as answer) to '${file}'; select answer + 1 as next from '${file}'`)
    expect(await page.locator('.grid-row .grid-cell').allInnerTexts()).toEqual(['43'])
  })
})
