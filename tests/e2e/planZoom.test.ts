/** Finding one's way in a large plan in the real app: to the slowest operator, and by zooming and dragging. */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeAndRemove, launchApp, runToEnd } from './app'

const root = resolve(__dirname, '../..')

let app: ElectronApplication
let page: Page
let userData: string

const plan = () => page.locator('.plan')
const diagram = () => page.locator('.plan-diagram')
const size = (): Promise<string> => page.locator('.plan-zoom-level').innerText()
const zoomButton = (name: string) => page.locator('.plan-zoom').getByRole('button', { name, exact: true })
/** Whether all of an element is within the part of the diagram that shows. */
const inView = (selector: string): Promise<boolean> =>
  diagram().evaluate((box, find) => {
    const view = box.getBoundingClientRect()
    const { left, right, top, bottom } = box.querySelector(find)!.getBoundingClientRect()
    return left >= view.left && right <= view.left + box.clientWidth && top >= view.top && bottom <= view.top + box.clientHeight
  }, selector)
const scrolled = (): Promise<{ left: number; top: number; more: boolean }> =>
  diagram().evaluate((box) => ({
    left: box.scrollLeft,
    top: box.scrollTop,
    more: box.scrollWidth > box.clientWidth || box.scrollHeight > box.clientHeight
  }))

async function run(sql: string): Promise<void> {
  await page.locator('.monaco-editor').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(sql)
  await runToEnd(page)
  await page.locator('.status-bar', { hasText: /Query executed successfully|Query completed with errors/ }).waitFor()
}

beforeAll(async () => {
  userData = realpathSync.native(mkdtempSync(join(tmpdir(), 'queryworkshop-e2e-')))
  app = await launchApp({
    args: [root],
    cwd: root,
    env: { ...(process.env as Record<string, string>), QUERY_WORKSHOP_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.monaco-editor').first().waitFor()
  await page.locator('.status-bar', { hasText: 'DuckDB v' }).waitFor()
  await page.getByRole('button', { name: 'Actual Plan' }).click()
  // Seven joins, which make a plan several times as wide as the window.
  const part = (n: number): string => `join (select g, sum(id) as s${n} from big where id % 7 <> ${n} group by g) j${n} using (g)`
  const joins = Array.from({ length: 7 }, (_each, n) => part(n))
  await run(`create or replace temp table big as select range as id, range % 100 as g from range(300000);`)
  await run(`select g, count(*) as n from big ${joins.join(' ')} group by g order by g`)
  await page.getByRole('tab', { name: 'Execution Plan' }).click()
  await plan().waitFor()
})

afterAll(() => closeAndRemove(app, userData))

describe('A large execution plan', () => {
  it('goes to the operator that took the most time', async () => {
    const link = plan().getByRole('button', { name: /^Slowest: / })
    const [, title, share] = /^Slowest: (.+) (\d+)%$/.exec(await link.innerText())!
    const shares = await page.locator('.plan-node-share').allInnerTexts()
    expect(Number(share)).toBe(Math.max(...shares.map((each) => parseInt(each, 10))))
    // From the far end of the plan, where it is not in view.
    await page.locator('.plan-node').first().focus()
    await page.keyboard.press('End')
    await link.click()
    const slowest = page.locator('.plan-node[aria-pressed="true"]')
    expect(await slowest.locator('.plan-node-title').innerText()).toBe(title)
    expect(await slowest.locator('.plan-node-share').innerText()).toBe(`${share}%`)
    expect(await slowest.evaluate((node) => node === document.activeElement)).toBe(true)
    expect(await inView('.plan-node[aria-pressed="true"]')).toBe(true)
    expect(await page.getByTestId('plan-details').locator('.plan-details-title').innerText()).toBe(title)
  })

  it('shows whole with Fit, and at its own size again', async () => {
    expect((await scrolled()).more).toBe(true)
    await zoomButton('Fit').click()
    expect((await scrolled()).more).toBe(false)
    for (const which of [':first-of-type', ':last-of-type']) expect(await inView(`.plan-node${which}`)).toBe(true)
    expect(parseInt(await size(), 10)).toBeLessThan(100)
    await page.locator('.plan-zoom-level').click()
    expect(await size()).toBe('100%')
    expect((await scrolled()).more).toBe(true)
  })

  it('zooms around the pointer with Ctrl and the wheel, and the window keeps its size', async () => {
    // An operator in the middle of the plan, which can come closer without the plan's edge getting in the way.
    const node = page.locator('.plan-node').nth(6)
    await node.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }))
    const before = (await node.boundingBox())!
    const windowWidth = await page.evaluate(() => innerWidth)
    const [x, y] = [before.x + before.width / 4, before.y + before.height / 2]
    await page.mouse.move(x, y)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -100)
    await expect.poll(size).toBe('126%')
    await page.keyboard.up('Control')
    const after = (await node.boundingBox())!
    expect(after.width / before.width).toBeCloseTo(1.26, 1)
    expect(Math.abs(after.x + after.width / 4 - x)).toBeLessThan(2)
    expect(await page.evaluate(() => innerWidth)).toBe(windowWidth)
    // Without Ctrl the wheel scrolls.
    await page.mouse.wheel(-60, 0)
    await expect.poll(async () => (await node.boundingBox())!.x).toBeGreaterThan(after.x + 20)
    expect(await size()).toBe('126%')
  })

  it('brings the operator an arrow key goes to into view, however close', async () => {
    while ((await zoomButton('Zoom In').getAttribute('aria-disabled')) === 'false') await zoomButton('Zoom In').click()
    expect(await size()).toBe('200%')
    await page.locator('.plan-node').first().focus()
    for (const key of ['ArrowRight', 'ArrowRight', 'End', 'ArrowLeft', 'Home']) {
      await page.keyboard.press(key)
      expect(await inView('.plan-node[aria-pressed="true"]'), key).toBe(true)
    }
  })

  it('moves with the pointer when its empty canvas is dragged, and is left so', async () => {
    await page.locator('.plan-zoom-level').click()
    await diagram().evaluate((box) => box.scrollTo(300, 0))
    // Between two rows of operators, where there is nothing.
    const box = (await diagram().boundingBox())!
    const empty = await diagram().evaluate((element) => {
      const { left, top } = element.getBoundingClientRect()
      for (let y = element.clientHeight - 5; y > 5; y -= 5) {
        for (let x = element.clientWidth - 5; x > 150; x -= 5) {
          if (!document.elementFromPoint(left + x, top + y)?.closest('.plan-node')) return { x, y }
        }
      }
      return null
    })
    const [x, y] = [box.x + empty!.x, box.y + empty!.y]
    expect(await page.evaluate(([atX, atY]) => getComputedStyle(document.elementFromPoint(atX, atY)!).cursor, [x, y])).toBe('grab')
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 60, y, { steps: 4 })
    await page.mouse.move(x - 120, y, { steps: 4 })
    await page.mouse.up()
    await page.mouse.move(x - 20, y, { steps: 4 })
    expect((await scrolled()).left).toBe(420)
    // The keyboard is on the plan.
    expect(await page.evaluate(() => document.activeElement?.classList.contains('plan-node'))).toBe(true)

    await zoomButton('Zoom Out').click()
    const left = await scrolled()
    await page.getByRole('tab', { name: 'Messages' }).click()
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    expect(await size()).toBe('90%')
    expect(await scrolled()).toEqual(left)
  })

  it('stays on the plan from run to run, at its size and with its operator', async () => {
    const summed = (most: number): string => `select g, sum(id) as total from big where id < ${most} group by g`
    const zoomed = await size()
    await run(summed(1000))
    // The query it is of tells the new plan from the one that showed until the run was over.
    const shows = (most: number) => page.locator('.plan-head-sql', { hasText: `id < ${most} ` })
    await shows(1000).waitFor()
    expect(await page.getByRole('tab', { name: 'Execution Plan' }).getAttribute('aria-selected')).toBe('true')
    expect(await size()).toBe(zoomed)
    await page.locator('.plan-node').last().click()
    const chosen = await page.locator('.plan-node[aria-pressed="true"]').getAttribute('aria-label')
    await zoomButton('Fit').click()
    const fitted = parseInt(await size())
    await run(summed(2000))
    await shows(2000).waitFor()
    // In a small window Fit makes a plan smaller than the next one opens at, which can still be read.
    expect(parseInt(await size())).toBe(Math.max(50, fitted))
    const again = await page.locator('.plan-node[aria-pressed="true"]').getAttribute('aria-label')
    expect(again!.split(',')[0]).toBe(chosen!.split(',')[0])
    expect(await page.locator('.plan-node').last().getAttribute('aria-pressed')).toBe('true')
    // One that fails goes to what went wrong.
    await run('select nothing from big')
    await page.getByRole('tab', { name: 'Messages', selected: true }).waitFor()
    expect(await page.getByRole('tab', { name: 'Execution Plan' }).count()).toBe(0)
  })

  it('is copied as text from its right-click menu, by the keyboard too', async () => {
    await app.evaluate(({ clipboard }) => {
      const kept = globalThis as { copiedText?: string }
      clipboard.writeText = ((text: string) => {
        kept.copiedText = text
      }) as typeof clipboard.writeText
      // Read back by the app on Windows, to see that it got there.
      clipboard.readText = async () => kept.copiedText ?? ''
    })
    const copied = (): Promise<string | undefined> => app.evaluate(() => (globalThis as { copiedText?: string }).copiedText)
    await run('select count(*) as n from big where id > 5 group by g')
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    const scan = page.locator('.plan-node', { hasText: 'Seq Scan' })
    await scan.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy Plan as Text' }).click()
    await expect.poll(copied).toMatch(/^Query 1: actual plan, .+\r?\nselect count\(\*\) as n from big where id > 5 group by g\r?\n[^]*-> Seq Scan: /)
    await expect.poll(() => scan.evaluate((node) => node === document.activeElement)).toBe(true)
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: 'Copy Operator Details' }).click()
    await expect.poll(copied).toMatch(/^Seq Scan\r?\nActual rows: /)
  })

  it('keeps the place among several plans from run to run, with the keyboard on the operator that had it', async () => {
    const script = (most: number): string =>
      Array.from({ length: 6 }, (_each, n) => `select g, count(*) as n from big where id < ${most + n} group by g order by g;`).join('\n')
    const body = page.getByTestId('plans')
    const shows = (most: number) => plan().first().locator('.plan-head-sql', { hasText: `id < ${most} ` })
    // How far the fifth plan is from the top of what shows of them all.
    const fifth = (): Promise<number> =>
      body.evaluate((box) => Math.round(box.children[4].getBoundingClientRect().top - box.getBoundingClientRect().top))
    const place = (): Promise<number> => body.evaluate((box) => Math.round(box.scrollTop))
    /** The query whose plan has the keyboard, and whether the operator that has it can be seen. */
    const keyboard = (): Promise<{ plan?: number; seen: boolean }> =>
      body.evaluate((box) => {
        const node = document.activeElement!
        const view = box.getBoundingClientRect()
        const { top, bottom } = node.getBoundingClientRect()
        const at = [...box.children].indexOf(node.closest('.plan')!)
        return { ...(at === -1 ? {} : { plan: at + 1 }), seen: top >= view.top - 1 && bottom <= view.bottom + 1 }
      })
    await run(script(1000))
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    await shows(1000).waitFor()
    await expect.poll(() => plan().count()).toBe(6)
    await plan().nth(4).locator('.plan-node').first().click()
    expect(await keyboard()).toEqual({ plan: 5, seen: true })

    // Run from the editor, the place is kept.
    const before = await fifth()
    expect(await place()).toBeGreaterThan(0)
    await run(script(2000))
    await shows(2000).waitFor()
    expect(await fifth()).toBe(before)
    // Also when another tab of the pane is looked at meanwhile.
    const left = await place()
    await page.getByRole('tab', { name: 'Messages' }).click()
    await body.waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Execution Plan' }).click()
    await body.waitFor()
    await expect.poll(place).toBe(left)

    // Run from the plan, so is the keyboard.
    const node = plan().nth(4).locator('.plan-node').first()
    await node.click()
    const held = await place()
    await plan().first().evaluate((section) => section.setAttribute('data-before', ''))
    await runToEnd(page)
    await page.locator('.plan[data-before]').waitFor({ state: 'detached' })
    expect(await keyboard()).toEqual({ plan: 5, seen: true })
    expect(await place()).toBe(held)

    // The menu of a plan that goes would copy that one still.
    await node.click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    await plan().first().evaluate((section) => section.setAttribute('data-before', ''))
    await runToEnd(page)
    await page.locator('.plan[data-before]').waitFor({ state: 'detached' })
    expect(await page.getByRole('menu').count()).toBe(0)
    expect(await keyboard()).toEqual({ plan: 5, seen: true })
  })

  it('answers at once with 500 operators', async () => {
    const parts = Array.from({ length: 260 }, (_each, n) => `select count(*) as n from big where id > ${n}`)
    await page.locator('.monaco-editor').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(parts.join(' union all '))
    // To its end, so that nothing of it is still being drawn while the page is timed.
    await runToEnd(page, () => page.keyboard.press('ControlOrMeta+L'))
    await expect.poll(() => page.locator('.plan-node').count()).toBeGreaterThan(500)
    // The time until what was done is on the screen, by the page's own clock. Each is done five times from the same
    // start and the quickest counts: a machine busy with something else holds up one of them, a slow page all.
    const took = await page.evaluate(async () => {
      const painted = (): Promise<void> => new Promise((done) => requestAnimationFrame(() => setTimeout(done)))
      const timed = async (act: () => void): Promise<number> => {
        const start = performance.now()
        act()
        await painted()
        return Math.round(performance.now() - start)
      }
      const box = document.querySelector('.plan-diagram')!
      const nodes = document.querySelectorAll<HTMLElement>('.plan-node')
      const [zoomOut, ownSize, zoomIn, fit] = document.querySelectorAll<HTMLElement>('.plan-zoom button')
      const wheel = (): void => void box.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, ctrlKey: true, cancelable: true }))
      const acts = [() => nodes[250].click(), wheel, wheel, () => zoomOut.click(), () => zoomIn.click(), () => fit.click()]
      const times = acts.map(() => Infinity)
      for (let round = 0; round < 5; round++) {
        nodes[0].click()
        ownSize.click()
        await painted()
        for (const [at, act] of acts.entries()) times[at] = Math.min(times[at], await timed(act))
      }
      return times
    })
    // Far more than it takes, for a slow machine.
    expect(Math.max(...took), took.join(', ')).toBeLessThan(500)
    // This one is far too long to fit: it is made as small as a plan gets.
    expect(await size()).toBe('5%')
  })
})
