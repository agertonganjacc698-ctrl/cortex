import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import net from 'node:net'
import { spawn, type ChildProcess } from 'node:child_process'

/**
 * Auto-start Cortex Core in `pnpm dev`, so the browser preview is
 * plug-and-play. If the bridge (or Tauri) already owns port 8765, reuse it.
 */
function coreBridgePlugin() {
  let child: ChildProcess | null = null
  let startedByUs = false

  return {
    name: 'cortex-core',
    configureServer(server: any) {
      const probe = net.connect({ port: 8765, host: '127.0.0.1' })
      probe.once('connect', () => probe.end())
      probe.once('error', () => {
        child = spawn(process.execPath, ['server/cortex-core.mjs'], {
          cwd: __dirname,
          stdio: 'inherit',
          env: { ...process.env, CORTEX_DEV_UI_ORIGIN: 'http://localhost:1420' },
        })
        startedByUs = true
        child.on('exit', () => {
          child = null
        })
      })

      server.httpServer?.once('close', () => {
        if (startedByUs && child) child.kill()
      })
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), coreBridgePlugin()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  // Prevent Vite from obscuring rust errors
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
})
