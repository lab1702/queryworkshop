// The commit the screenshot workflow makes: when the new picture is put on main, and when it is left to the next run.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml') as { load(text: string): unknown }
const root = resolve(__dirname, '..')

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-screenshot-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('the screenshot workflow commit', () => {
  interface Step {
    name?: string
    run?: string
  }
  const workflow = yaml.load(readFileSync(join(root, '.github/workflows/screenshot.yml'), 'utf8')) as {
    jobs: { commit: { steps: Step[] } }
  }
  const script = workflow.jobs.commit.steps.find((step) => step.name === 'Commit the picture if it changed')?.run ?? ''

  /** Git's own bash on Windows, where `bash` may be WSL's; elsewhere the one on the path. */
  function bash(): string | undefined {
    if (process.platform !== 'win32') return 'bash'
    const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
    const candidate = resolve(execPath, '../../../bin/bash.exe')
    return existsSync(candidate) ? candidate : undefined
  }
  const shell = bash()

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_NOSYSTEM: '1'
  }
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (folder: string, file: string, text: string): void => {
    mkdirSync(join(folder, file, '..'), { recursive: true })
    writeFileSync(join(folder, file), text)
  }

  /** Adds a commit with what `change` writes to the main of `origin`, from a checkout next to it. */
  function commitTo(origin: string, message: string, change: (author: string) => void): void {
    const author = join(origin, '../author')
    git(join(origin, '..'), 'clone', origin, author)
    change(author)
    git(author, 'add', '.')
    git(author, 'commit', '-m', message)
    git(author, 'push', 'origin', 'HEAD:main')
  }

  // A remote whose main has the commit the picture was taken from. Each test has a copy of it, and none changes this one.
  let first: string
  let takenFrom: string
  beforeAll(() => {
    first = join(dir, 'first', 'origin.git')
    mkdirSync(first, { recursive: true })
    git(first, 'init', '--bare', '--initial-branch=main')
    commitTo(first, 'first', (author) => {
      write(author, 'src/app.css', 'body {}')
      write(author, 'docs/screenshot.png', 'old picture')
      write(author, 'README.md', 'readme')
    })
    takenFrom = git(first, 'rev-parse', 'main')
  }, 60_000)

  /**
   * A remote whose main has the commit the picture was taken from, then whatever `moveOn` adds,
   * and a checkout of the first commit holding the new picture, as the job has it.
   */
  function setUp(name: string, moveOn?: (author: string) => void): { origin: string; work: string } {
    const origin = join(dir, name, 'origin.git')
    const work = join(dir, name, 'work')
    cpSync(first, origin, { recursive: true })
    if (moveOn) commitTo(origin, 'moved on', moveOn)
    git(join(dir, name), 'clone', origin, work)
    git(work, 'checkout', '--detach', takenFrom)
    write(work, 'docs/screenshot.png', 'new picture')
    return { origin, work }
  }

  const runStep = (work: string): number => spawnSync(shell!, ['-c', script], { cwd: work, env, encoding: 'utf8' }).status ?? -1
  const mainOf = (origin: string): string => git(origin, 'rev-parse', 'main')
  const pictureOn = (origin: string): string => git(origin, 'show', 'main:docs/screenshot.png')

  it.skipIf(!shell)('pushes the picture when main has not moved', () => {
    const { origin, work } = setUp('still')
    expect(runStep(work)).toBe(0)
    expect(pictureOn(origin)).toBe('new picture')
    expect(git(origin, 'rev-parse', 'main~1')).toBe(takenFrom)
  })

  it.skipIf(!shell)('puts the picture on top of a main that moved on with a change that starts no run', () => {
    const { origin, work } = setUp('readme', (author) => write(author, 'README.md', 'readme, edited'))
    const moved = mainOf(origin)
    expect(runStep(work)).toBe(0)
    expect(pictureOn(origin)).toBe('new picture')
    expect(git(origin, 'rev-parse', 'main~1')).toBe(moved)
    expect(git(origin, 'show', 'main:README.md')).toBe('readme, edited')
  })

  it.skipIf(!shell)('leaves the picture to the next run when main moved on with a change to what it shows', () => {
    const { origin, work } = setUp('source', (author) => write(author, 'src/app.css', 'body { color: red }'))
    const moved = mainOf(origin)
    expect(runStep(work)).toBe(0)
    expect(mainOf(origin)).toBe(moved)
    expect(pictureOn(origin)).toBe('old picture')
  })

  it.skipIf(!shell)('commits nothing when the picture is unchanged', () => {
    const { origin, work } = setUp('same')
    write(work, 'docs/screenshot.png', 'old picture')
    const before = mainOf(origin)
    expect(runStep(work)).toBe(0)
    expect(mainOf(origin)).toBe(before)
  })
})
