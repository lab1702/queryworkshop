import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openTransaction } from '../src/engine/closing'
import { EngineSession } from '../src/engine/session'
import { closeWarnings, engineCloseRisks, NO_RISKS, readCloseRisks } from '../src/shared/closing'

const require = createRequire(import.meta.url)
const root = resolve(__dirname, '..')

// index.ts cannot run outside Electron, so what it does is read from it, as in the earlier reviews.
const source = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
const engineSource = readFileSync(join(root, 'src/engine/index.ts'), 'utf8')
const part = (pattern: RegExp, text = source): string => pattern.exec(text)?.[0] ?? ''

describe('a crashed page whose close was called off', () => {
  it('is offered Reload again, so the transaction that was kept can still be reached', () => {
    const asking = part(/function mayClose[\s\S]*?\n\}/)
    expect(asking).toMatch(/if \(!allowed && !window\.isDestroyed\(\) && window\.webContents\.isCrashed\(\)\) void recoverPage\(window\)/)
  })

  it('has one offer up at a time', () => {
    const recovering = part(/async function recoverPage[\s\S]*?\n\}/)
    expect(recovering).toMatch(/recovering\.has\(window\)\) return\s*recovering\.add\(window\)/)
    expect(recovering).toMatch(/finally \{\s*recovering\.delete\(window\)\s*\}/)
  })
})

describe('closing while the engine saves results as Parquet and the page cannot say', () => {
  let session: EngineSession
  let folder: string
  beforeEach(async () => {
    session = await EngineSession.open(':memory:')
    folder = mkdtempSync(join(tmpdir(), 'queryworkshop-review9-'))
  })
  afterEach(() => {
    session.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('counts the save, and does not wait to ask the window that is saving', async () => {
    // Runs for half a minute or so, and then ends: a cancel that is lost fails this test instead of
    // holding up every one after it. On a machine fast enough to end it sooner, the time the cancel
    // took still fails it.
    const saving = session.exportParquet({
      tabId: 'saving',
      runId: 'export-1',
      source: { sql: 'select count(*) as n from range(10000000000) t(i) where i % 7 = 3', context: 'memory.main' },
      path: join(folder, 'out.parquet'),
      part: join(folder, 'out.parquet.0123456789ab.part'),
      database: 'memory'
    })
    const settled = saving.then(
      () => undefined,
      () => undefined
    )
    let stopping = Infinity
    try {
      await expect.poll(() => session.tabDatabaseList().some(({ tabId }) => tabId === 'saving')).toBe(true)
      // As answerCloseRisks asks it: no run is under way, and one window is saving.
      const asked: string[] = []
      const tabIds = session.tabDatabaseList().map(({ tabId }) => tabId)
      const risks = await engineCloseRisks(
        tabIds,
        new Set(),
        (tabId) => {
          asked.push(tabId)
          return openTransaction(session, tabId)
        },
        new Set(['saving'])
      )
      expect(asked).toEqual([])
      expect(risks).toEqual({ ...NO_RISKS, exporting: 1 })
      expect(closeWarnings(risks)).toEqual(['Results are being saved to a file. The file will not be written.'])
    } finally {
      const cancelled = performance.now()
      session.cancelAll()
      await settled
      stopping = performance.now() - cancelled
    }
    // The save was stopped, not left to end on its own.
    expect(await saving).toEqual({ rows: 0, cancelled: true })
    expect(stopping).toBeLessThan(3_000)
  })

  it('has main read the count from the engine, and the engine count each save while it runs', () => {
    expect(readCloseRisks({ running: 0, exporting: 1, transactions: 0 })).toEqual({ ...NO_RISKS, exporting: 1 })
    expect(engineSource).toMatch(
      /case 'exportParquet': \{[\s\S]*?const stopExporting = noteExporting\(request\.tabId\)\s*try \{[\s\S]*?session\.exportParquet\(request\)[\s\S]*?finally \{\s*stopExporting\(\)/
    )
    const answering = part(/async function answerCloseRisks[\s\S]*?\n\}/, engineSource)
    expect(answering).toContain('new Set(exportingTabs.keys())')
    expect(answering).toMatch(/ENGINE_CLOSE_RISKS_ANSWER, id, running, exporting, transactions \}/)
  })
})

describe('closing the window on Windows and Linux', () => {
  it('goes the way File > Exit does, so the hidden window still holds back a Windows shutdown', () => {
    const closing = part(/window\.on\('close', \(event\) => \{[\s\S]*?\n {2}\}\)/)
    // Before anything lets the window close by itself, which would take it away before the engine stops.
    expect(closing).toMatch(
      /if \(quitting\) return\s*(?:\/\/.*\s*)*if \(process\.platform !== 'darwin'\) \{\s*event\.preventDefault\(\)\s*app\.quit\(\)\s*return\s*\}\s*if \(closeAllowed\) return/
    )
    // The quit hides the window, and only then stops the engine.
    expect(part(/async function prepareToQuit[\s\S]*?\n\}/)).toMatch(/window\.hide\(\)\s*await stopEngine\(\)/)
  })
})

describe('Save Results As, answered after the page that asked was replaced', () => {
  it('starts no file for it', () => {
    const starting = part(/ipcMain\.handle\('export:start'[\s\S]*?\n\}\)/)
    expect(starting).toMatch(/const generation = pageGeneration\s*const result = await dialog\.showSaveDialog/)
    const check = starting.indexOf('generation !== pageGeneration')
    expect(check).toBeGreaterThan(starting.indexOf('showSaveDialog'))
    expect(check).toBeLessThan(starting.indexOf('startExport('))
    expect(check).toBeLessThan(starting.indexOf('expectEnginePart('))
    expect(starting).toMatch(/event\.sender\.isDestroyed\(\) \|\| event\.sender\.isCrashed\(\)\) \{\s*return null/)
    // A new page is counted whether the old one crashed or is being loaded again.
    expect(part(/window\.webContents\.on\('render-process-gone'[\s\S]*?\n {2}\}\)/)).toMatch(/pageGeneration\+\+/)
    expect(part(/window\.webContents\.on\('did-start-navigation'[\s\S]*?\n {2}\}\)/)).toMatch(/isSameDocument\) return\s*pageGeneration\+\+/)
  })
})

describe('the installers and the packaged-app test', () => {
  const yaml = require('js-yaml') as { load(text: string): unknown }
  const config = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as {
    electronFuses: { [fuse: string]: boolean }
  }
  const { TEST_DIST_CONFIG } = require('../scripts/test-dist.cjs') as { TEST_DIST_CONFIG: object }

  it('ship with --inspect turned off', () => {
    expect(config.electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true
    })
  })

  it('packs the app for test:dist with --inspect on and every other switch as the installers have it', async () => {
    // electron-builder's own reading of its configuration, with the test's laid over it as build() does.
    const { getConfig } = require('app-builder-lib/out/util/config/config') as {
      getConfig(projectDir: string, configPath: string | null, configFromOptions: object | null): Promise<{ electronFuses?: object }>
    }
    const packed = await getConfig(root, null, structuredClone(TEST_DIST_CONFIG))
    expect(packed.electronFuses).toEqual({ ...config.electronFuses, enableNodeCliInspectArguments: true })
    const script = readFileSync(join(root, 'scripts/test-dist.cjs'), 'utf8')
    expect(script).toMatch(/await build\(\{ dir: true, projectDir: join\(__dirname, '\.\.'\), config: TEST_DIST_CONFIG \}\)/)
    expect(script).not.toContain("run('npx electron-builder")
  })
})
