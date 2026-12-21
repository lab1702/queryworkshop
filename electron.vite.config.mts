import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "worker-src 'self' blob:"
].join('; ')

/** Where in the page the policy goes. */
const CSP_PLACE = '<!-- csp -->'

/**
 * Adds the Content-Security-Policy to built pages only: the dev server needs
 * inline scripts and a websocket for hot reload, which the policy forbids.
 */
function cspPlugin(): Plugin {
  return {
    name: 'queryworkshop-csp',
    transformIndexHtml(html, ctx) {
      if (ctx.server) return html
      // Without the place for it the page would be built without a policy, and nothing would show it.
      if (!html.includes(CSP_PLACE)) throw new Error(`The page has no ${CSP_PLACE} to put its Content-Security-Policy in.`)
      return html.replace(CSP_PLACE, `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
    }
  }
}

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          engine: resolve('src/engine/index.ts')
        }
      }
    }
  },
  preload: {},
  renderer: {
    plugins: [react(), cspPlugin()]
  }
})
