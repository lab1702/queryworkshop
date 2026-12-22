/**
 * Draws build/icon.png from build/icon.svg. The installers' icons are made from that PNG.
 * Run with: npx electron scripts/icon.cjs
 */
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const SIZE = 1024
app.disableHardwareAcceleration()
void app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: { offscreen: true, zoomFactor: 1 }
  })
  const svg = readFileSync(join(__dirname, '../build/icon.svg'), 'utf8')
  const page = `<body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${SIZE}" height="${SIZE}" style="display:block" `)}</body>`
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const image = (await window.webContents.capturePage()).resize({ width: SIZE, height: SIZE })
  writeFileSync(join(__dirname, '../build/icon.png'), image.toPNG())
  app.quit()
})
