/** What the end-to-end tests of the editor share: typing in it, reading its script, and its list of suggestions. */
import type { ConsoleMessage, Page } from 'playwright-core'
import { expect } from 'vitest'
import type { EditorHandle } from '../../src/renderer/src/components/Editor'
import { replaceScript, runScript } from './app'

/** Has every error of the page put in `problems`, from the first on: for `watch` of `openApp`. */
export const noteProblems =
  (problems: string[]) =>
  (page: Page): void => {
    page.on('pageerror', (error) => problems.push(String(error)))
    page.on('console', (message: ConsoleMessage) => {
      if (message.type() === 'error') problems.push(message.text())
    })
  }

/** Makes the tables that the tests of the editor write about, and waits until the editor has heard of them. */
export async function makeOrders(page: Page): Promise<void> {
  await runScript(page, 'create table orders(id integer, total integer); create table orgs(id integer, name varchar)')
  await page.locator('.tree-row', { hasText: 'main.orgs' }).waitFor()
}

/** What the tests of a file do in the editor of the page. `current` gives the page, as for `inPage`. */
export function inScript(current: () => Page) {
  const widget = () => current().locator('.suggest-widget.visible')

  /** Calls what the page has the editor do, on the handle React gave the page. */
  async function editor<K extends keyof EditorHandle>(method: K, ...args: Parameters<EditorHandle[K]>): Promise<ReturnType<EditorHandle[K]>> {
    return current().evaluate(
      ([name, given]) => {
        const host = document.querySelector('.editor-host')!
        let fiber = (host as any)[Object.keys(host).find((key) => key.startsWith('__reactFiber$'))!]
        while (!fiber.memoizedProps?.ref?.current?.getRunText) fiber = fiber.return
        return fiber.memoizedProps.ref.current[name](...given)
      },
      [method, args] as [string, any[]]
    )
  }
  /** The id of the query window in front, which its tab is named by. */
  const activeId = async (): Promise<string> =>
    (await current().locator('.doc-tabs [role="tab"][aria-selected="true"]').getAttribute('id'))!.split('-tab-')[1]
  /** The whole script, with the line ends it has: those of the system in a window that began empty. */
  const written = async (): Promise<string> => (await editor('snapshot', await activeId())).text
  const script = async (): Promise<string> => (await written()).replaceAll('\r\n', '\n')
  /** The script the editor shows and types in, which is that of the tab in front only a moment after the tab has changed. */
  const inEditor = async (): Promise<string> => (await editor('getRunText')).script!

  /** Waits by the page's own clock: whatever it was to do sooner is done then, however slow it is. */
  const pageWaits = (ms: number): Promise<void> =>
    current().evaluate((wait) => new Promise<void>((done) => setTimeout(done, wait)), ms)
  /** Waits for longer than a list that opens by itself takes to be made, and then to be shown. */
  const noList = async (): Promise<void> => {
    await pageWaits(250)
    await pageWaits(250)
    expect(await widget().count()).toBe(0)
  }

  /** Puts a script in the editor at once, without the list of suggestions. */
  const put = (sql: string): Promise<void> => replaceScript(current(), sql)
  /** Types it, as a user would: with a pause at each key, in which the list opens while there is more to come. */
  async function type(sql: string): Promise<void> {
    await put('')
    await current().keyboard.type(sql, { delay: 15 })
  }

  const highlighted = (): Promise<string> => widget().locator('.monaco-list-row.focused .label-name').innerText()
  /**
   * The labels in the suggestion list, top first. The list is narrowed again as
   * each letter arrives, so it is read once two looks in a row show the same.
   */
  async function suggestions(): Promise<string[]> {
    await widget().locator('.monaco-list-row').first().waitFor()
    const read = (): Promise<string[]> => widget().locator('.monaco-list-row .label-name').allInnerTexts()
    let list = await read()
    await expect
      .poll(async () => {
        const previous = list
        await current().waitForTimeout(100)
        list = await read()
        return list.length > 0 && list.join('\n') === previous.join('\n')
      })
      .toBe(true)
    return list
  }

  return { widget, editor, activeId, written, script, inEditor, pageWaits, noList, put, type, highlighted, suggestions }
}
