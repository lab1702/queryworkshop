/**
 * Takes the screenshot at the top of the README: the built app with a query in
 * the editor and its estimated plan drawn underneath. Run it with
 * `npm run screenshot`, which builds the app first.
 *
 * The estimated plan is used, not the actual one, because the actual plan
 * shows how long each operator took, and the picture would change on every
 * run. Nothing else on the screen depends on the time or the machine, so the
 * workflow that keeps the picture up to date only commits it when the UI did
 * change.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'docs', 'screenshot.png')

// No line is indented: the editor indents a new line as the one before it.
const QUERY = `-- Large orders that shipped, with the customer's region
select o.id, c.region, o.amount
from orders o
join customers c on c.id = o.customer_id
where o.status = 'shipped'
and o.amount > 100;`

const userData = mkdtempSync(join(tmpdir(), 'queryworkshop-screenshot-'))
// Nobody is there to say that the tables made here can go as the app closes.
writeFileSync(join(userData, 'memory-question.json'), JSON.stringify({ ask: false }))
const app = await electron.launch({
  args: [root],
  cwd: root,
  env: { ...process.env, QUERY_WORKSHOP_USER_DATA: userData }
})

try {
  const page = await app.firstWindow()
  // The same size on every machine, so that the picture only changes with the UI.
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.unmaximize()
    window.setContentSize(1280, 720)
  })
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()

  const type = async (sql) => {
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(sql)
  }

  await type(`create table customers as select range as id, ['North', 'South', 'East', 'West'][range % 4 + 1] as region from range(1000);
create table orders as select range as id, range % 1000 as customer_id, (range % 97) * 1.5 as amount, case when range % 5 = 0 then 'open' else 'shipped' end as status from range(50000);`)
  await page.keyboard.press('F5')
  await page.locator('.status-bar', { hasText: 'Query executed successfully' }).waitFor()

  await type(QUERY)
  await page.keyboard.press('ControlOrMeta+L')
  await page.getByTestId('plans').waitFor()
  await page.locator('.status-bar', { hasText: 'Estimated plan displayed' }).waitFor()
  await page.waitForTimeout(500)

  mkdirSync(dirname(out), { recursive: true })
  await page.screenshot({ path: out, animations: 'disabled', caret: 'hide' })
  console.log(`Saved ${out}`)
} finally {
  await Promise.race([app.close(), new Promise((done) => setTimeout(done, 15_000))]).catch(() => undefined)
  try {
    app.process().kill('SIGKILL')
  } catch {
    // It has gone by itself.
  }
  rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
}
