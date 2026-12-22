// Open Containing Folder, as the main process does it: what the page's path is taken for, and what is opened.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, expect, it } from 'vitest'
import { answerFolderRequests } from '../src/main/folderRequests'
import { fromPage } from '../src/main/fromPage'
import { FakeIpc, FakeWindow } from './mainFakes'

const dir = mkdtempSync(join(tmpdir(), 'queryworkshop-folders-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const window = new FakeWindow()
let done: string[]
let problem: string
let ask: (path: unknown, sender?: unknown) => Promise<unknown>
beforeEach(() => {
  done = []
  problem = ''
  const ipc = new FakeIpc()
  answerFolderRequests(fromPage(ipc.asIpc, () => window.asWindow), {
    showItemInFolder: (path) => void done.push(`show ${path}`),
    openPath: async (path) => (done.push(`open ${path}`), problem)
  })
  ask = (path, sender = window.webContents) => ipc.invoke('file:showInFolder', sender, path)
})

it('shows a file that is there in its folder, and opens the folder of one that has gone', async () => {
  const path = join(dir, 'a.sql')
  writeFileSync(path, '')
  await ask(path)
  await ask(join(dir, 'gone.sql'))
  expect(done).toEqual([`show ${path}`, `open ${dir}`])
})

it('says why when there is no folder, or it cannot be opened', async () => {
  await expect(ask(join(dir, 'none', 'a.sql'))).rejects.toThrow('The folder is not there.')
  problem = 'No file manager.'
  mkdirSync(join(dir, 'sub'))
  await expect(ask(join(dir, 'sub', 'a.sql'))).rejects.toThrow('No file manager.')
})

it('opens nothing for what is no full path, or that somebody else asks for', async () => {
  for (const path of ['a.sql', '', 7, null]) await expect(ask(path)).rejects.toThrow('Not allowed.')
  // Nor what a program would be started by: the folder of a file "in" a program is that program.
  const program = join(dir, 'program.exe')
  writeFileSync(program, '')
  await expect(ask(join(program, 'a.sql'))).rejects.toThrow('The folder is not there.')
  await expect(ask(program, new FakeWindow().webContents)).rejects.toThrow('Not allowed.')
  expect(done).toEqual([])
})
