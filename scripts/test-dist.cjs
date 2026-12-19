/** Builds the unpacked app for this platform and runs the packaged-app test against it. */
const { execSync } = require('node:child_process')
const { existsSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const run = (command, env = {}) => execSync(command, { stdio: 'inherit', env: { ...process.env, ...env } })
run('npx electron-vite build')
run('npx electron-builder --dir')

const dist = join(__dirname, '../dist')
const folder = readdirSync(dist).find((name) => /-unpacked$/.test(name) || /^mac/.test(name))
const candidates = folder
  ? [
      join(dist, folder, 'Querywright.exe'),
      join(dist, folder, 'Querywright.app/Contents/MacOS/Querywright'),
      join(dist, folder, 'querywright')
    ]
  : []
const executable = candidates.find(existsSync)
if (!executable) throw new Error(`No packaged app found in ${dist}`)
run('npx vitest run --config vitest.e2e.config.mts tests/e2e/packaged.test.ts', { QUERYWRIGHT_PACKAGED: executable })
