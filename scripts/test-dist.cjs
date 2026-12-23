/** Builds the unpacked app for this platform and runs the packaged-app test against it. */
const { execSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const { join } = require('node:path')

/**
 * The folder electron-builder --dir packs the app into for this platform and processor: win-unpacked,
 * linux-arm64-unpacked, mac-arm64 and so on, with no processor named for x64. It is worked out rather
 * than looked for, as dist/ is never emptied: a folder left by an earlier build for another processor
 * (win-arm64-unpacked, say) would be found before the one just built, and the old app tested.
 */
function unpackedFolder(platform, arch) {
  const key = { win32: 'win', darwin: 'mac', linux: 'linux' }[platform]
  if (!key) throw new Error(`electron-builder does not pack for ${platform}`)
  const suffix = arch === 'x64' ? '' : `-${arch}`
  return key === 'mac' ? `mac${suffix}` : `${key}${suffix}-unpacked`
}

/** Where the app's executable is in that folder. */
function executableIn(folder, platform) {
  if (platform === 'win32') return join(folder, 'Query Workshop.exe')
  if (platform === 'darwin') return join(folder, 'Query Workshop.app/Contents/MacOS/Query Workshop')
  return join(folder, 'queryworkshop')
}

/**
 * What this pack has on top of electron-builder.yml. The installers have the --inspect switch
 * turned off, as with it anyone who can start the app could run any code in it under its name
 * (and on macOS with the folders it was given access to). Playwright, which drives the app here,
 * starts it with --inspect=0 and works through the Node.js inspector, so this one pack, which is
 * never shipped, has it on. Every other switch is as the installers have it.
 *
 * Playwright also starts it with --remote-debugging-port=0, which the app takes out of its command
 * line when it is packaged (src/main/debugSwitches.ts). The mark in this pack's package.json has it
 * left in. It is not built into out/, as the installers are packed from the same out/ afterwards.
 */
const TEST_DIST_CONFIG = { electronFuses: { enableNodeCliInspectArguments: true }, extraMetadata: { queryWorkshopTestPack: true } }

module.exports = { unpackedFolder, executableIn, TEST_DIST_CONFIG }

async function main() {
  const run = (command, env = {}) => execSync(command, { stdio: 'inherit', env: { ...process.env, ...env } })
  run('npx electron-vite build')
  // Packed through electron-builder's own API, which lays TEST_DIST_CONFIG over electron-builder.yml
  // (on its command line, -c.electronFuses...=true would be the string "true", not a switch turned on).
  // With dir and no processor named, it packs for the one Node.js runs on.
  const { build } = require('electron-builder')
  await build({ dir: true, projectDir: join(__dirname, '..'), config: TEST_DIST_CONFIG })

  const dist = join(__dirname, '../dist')
  const executable = executableIn(join(dist, unpackedFolder(process.platform, process.arch)), process.platform)
  if (!existsSync(executable)) throw new Error(`No packaged app found at ${executable}`)
  run('npx vitest run --config vitest.e2e.config.mts tests/e2e/packaged.test.ts', { QUERY_WORKSHOP_PACKAGED: executable })
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
