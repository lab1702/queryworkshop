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

/**
 * Adds the Content-Security-Policy to built pages only: the dev server needs
 * inline scripts and a websocket for hot reload, which the policy forbids.
 */
function cspPlugin(): Plugin {
  return {
    name: 'querywright-csp',
    transformIndexHtml(html, ctx) {
      const tag = ctx.server ? '' : `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`
      return html.replace('<!-- csp -->', tag)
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
