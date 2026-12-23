/**
 * Chromium's switches for debugging the page from outside. Started with one, the app lets any program on the
 * computer run code in its page, and with that read and write the user's files. Electron's fuses, which turn off the
 * like for Node.js (see electron-builder.yml), do not cover them, so the app takes them out of its own command line.
 */
export const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe']

/**
 * What marks the one packaged app that keeps them, in its package.json: the one `npm run test:dist` packs for
 * Playwright, which drives it through such a port. It is put there as the app is packed (scripts/test-dist.cjs), so
 * nothing an app is started with or finds around it can turn them on. It is not in the built code either, as the
 * installers are packed from the same.
 */
export const TEST_PACK = 'queryWorkshopTestPack'

/** Takes the switches out, unless this is in development or the pack for the test. It must be done before Electron is ready. */
export function dropDebugSwitches(app: { isPackaged: boolean; commandLine: { removeSwitch(name: string): void } }, packageJson: () => unknown): void {
  if (!app.isPackaged || (packageJson() as { [TEST_PACK]?: unknown })[TEST_PACK] === true) return
  for (const name of DEBUG_SWITCHES) app.commandLine.removeSwitch(name)
}
