/** The build and CI files: the screenshot commit, the AppImage's file types and the packaged-app test's folder. */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml') as { load(text: string): unknown }
const root = resolve(__dirname, '..')

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'queryworkshop-build-'))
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

  /**
   * A remote whose main has the commit the picture was taken from, then whatever `moveOn` adds,
   * and a checkout of the first commit holding the new picture, as the job has it.
   */
  function setUp(name: string, moveOn?: (author: string) => void): { origin: string; work: string; takenFrom: string } {
    const origin = join(dir, name, 'origin.git')
    const author = join(dir, name, 'author')
    const work = join(dir, name, 'work')
    mkdirSync(origin, { recursive: true })
    git(origin, 'init', '--bare', '--initial-branch=main')
    git(join(dir, name), 'clone', origin, author)
    write(author, 'src/app.css', 'body {}')
    write(author, 'docs/screenshot.png', 'old picture')
    write(author, 'README.md', 'readme')
    git(author, 'add', '.')
    git(author, 'commit', '-m', 'first')
    git(author, 'push', 'origin', 'HEAD:main')
    const takenFrom = git(author, 'rev-parse', 'HEAD')
    if (moveOn) {
      moveOn(author)
      git(author, 'add', '.')
      git(author, 'commit', '-m', 'moved on')
      git(author, 'push', 'origin', 'HEAD:main')
    }
    git(join(dir, name), 'clone', origin, work)
    git(work, 'checkout', '--detach', takenFrom)
    write(work, 'docs/screenshot.png', 'new picture')
    return { origin, work, takenFrom }
  }

  const runStep = (work: string): number => spawnSync(shell!, ['-c', script], { cwd: work, env, encoding: 'utf8' }).status ?? -1
  const mainOf = (origin: string): string => git(origin, 'rev-parse', 'main')
  const pictureOn = (origin: string): string => git(origin, 'show', 'main:docs/screenshot.png')

  it.skipIf(!shell)('pushes the picture when main has not moved', () => {
    const { origin, work, takenFrom } = setUp('still')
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

describe('the AppImage file types', () => {
  interface Association {
    ext: string | string[]
    mimeType?: string
  }
  const config = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as {
    fileAssociations?: Association[]
    linux: { fileAssociations?: Association[]; mimeTypes?: string[] }
  }
  // As electron-builder gathers them for a Linux target.
  const associations = [...(config.fileAssociations ?? []), ...(config.linux.fileAssociations ?? [])]

  it('defines only the DuckDB type, once, for both its extensions', async () => {
    const { copyMimeTypes } = require('app-builder-lib/out/targets/appimage/appLauncher.js') as {
      copyMimeTypes(stageDir: string, options: { fileAssociations: Association[]; productName: string; executableName: string }): Promise<string | null>
    }
    const stage = join(dir, 'appimage')
    const written = await copyMimeTypes(stage, { fileAssociations: associations, productName: 'Query Workshop', executableName: 'queryworkshop' })
    const xml = readFileSync(join(stage, written!), 'utf8')
    // electron-builder labels every type it defines "Query Workshop document"; .sql files must keep the desktop's own label.
    expect(xml).not.toContain('application/sql')
    expect(xml.match(/<mime-type /g)).toHaveLength(1)
    expect(xml).toContain('<mime-type type="application/x-duckdb">')
    expect(xml).toContain('<glob pattern="*.duckdb"/>')
    expect(xml).toContain('<glob pattern="*.ddb"/>')
  })

  it('still offers the app for scripts and DuckDB databases', () => {
    // The desktop file's MimeType= line: linux.mimeTypes, then each association's type.
    const offered = [...(config.linux.mimeTypes ?? []), ...associations.flatMap((association) => association.mimeType ?? [])]
    expect(offered).toEqual(expect.arrayContaining(['application/sql', 'application/x-duckdb']))
  })
})

describe('the packaged-app test', () => {
  const { unpackedFolder, executableIn } = require('../scripts/test-dist.cjs') as {
    unpackedFolder(platform: string, arch: string): string
    executableIn(folder: string, platform: string): string
  }

  it('tests the folder electron-builder packs for this platform and processor, not another left in dist/', () => {
    expect(unpackedFolder('win32', 'x64')).toBe('win-unpacked')
    expect(unpackedFolder('win32', 'arm64')).toBe('win-arm64-unpacked')
    expect(unpackedFolder('linux', 'x64')).toBe('linux-unpacked')
    expect(unpackedFolder('linux', 'arm64')).toBe('linux-arm64-unpacked')
    expect(unpackedFolder('darwin', 'x64')).toBe('mac')
    expect(unpackedFolder('darwin', 'arm64')).toBe('mac-arm64')
  })

  it('names the folder as electron-builder does', () => {
    const { getArchSuffix, archFromString } = require('builder-util') as {
      getArchSuffix(arch: number, defaultArch?: string): string
      archFromString(name: string): number
    }
    for (const arch of ['x64', 'arm64', 'ia32']) {
      expect(unpackedFolder('win32', arch)).toBe(`win${getArchSuffix(archFromString(arch))}-unpacked`)
      expect(unpackedFolder('darwin', arch)).toBe(`mac${getArchSuffix(archFromString(arch))}`)
    }
  })

  it('finds the executable in it', () => {
    expect(executableIn('d', 'win32')).toBe(join('d', 'Query Workshop.exe'))
    expect(executableIn('d', 'darwin')).toBe(join('d', 'Query Workshop.app/Contents/MacOS/Query Workshop'))
    expect(executableIn('d', 'linux')).toBe(join('d', 'queryworkshop'))
  })
})
